//! A file's diff as hunks to act on. A hunk is staged whole from its heading; picking changed lines
//! narrows the verb to them. A commit's file only reads.

use super::{
    parts::{nothing, toolbar, trouble},
    patch::{FilePatch, parse, patch_for},
    scm::{Place, Scm},
};
use crate::{
    i,
    pages::{failed, fetch},
    theme::{Colors, FONT, MONO, colors, px},
    ui::{Dim, Look, button, col, icon, row, skeleton},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::{Value, json};
use std::{collections::{BTreeMap, BTreeSet}, rc::Rc};

#[derive(Clone, Copy, PartialEq)]
pub enum Verb {
    Stage,
    Unstage,
    Discard,
}

/// Which diff is on show, and what can be done with it.
#[derive(Clone, PartialEq)]
pub struct Shown {
    pub path: String,
    pub from: Option<String>,
    pub route: String,
    pub acts: bool,
    pub staged: bool,
    pub untracked: bool,
    pub place: Place,
}

struct Drawn {
    file: FilePatch,
    /// A hunk's heading, or one of its lines with its two numbers.
    rows: Vec<(usize, Option<(usize, usize, usize)>)>,
    longest: usize,
}

pub struct Hunks {
    route: String,
    raw: Option<Rc<Value>>,
    drawn: Option<Rc<Drawn>>,
    picked: BTreeMap<usize, BTreeSet<usize>>,
    list: ListState,
}

impl Default for Hunks {
    fn default() -> Self {
        Self { route: String::new(), raw: None, drawn: None, picked: BTreeMap::new(), list: ListState::new(0, ListAlignment::Top, gpui_kit::px(300.)) }
    }
}

impl Hunks {
    pub fn route(&self) -> &str {
        &self.route
    }

    fn read(&mut self, route: &str, cx: &App) {
        let found = fetch(route, cx);
        // Another file is not a refresh: its hunks must not stay under keys that would apply them.
        if self.route != route {
            *self = Self { route: route.into(), ..Self::default() };
        }
        let Some(found) = found else { return };
        if self.raw.as_ref().is_some_and(|r| Rc::ptr_eq(r, &found) || r["patch"] == found["patch"]) {
            self.raw = Some(found);
            return;
        }
        let file = parse(found["patch"].as_str().unwrap_or_default());
        let mut rows = Vec::new();
        for (h, hunk) in file.hunks.iter().enumerate() {
            rows.push((h, None));
            let (mut old, mut new) = (hunk.old, hunk.new);
            for (n, line) in hunk.lines.iter().enumerate() {
                rows.push((h, Some((n, if line.kind == '+' { 0 } else { old }, if line.kind == '-' { 0 } else { new }))));
                old += (line.kind != '+') as usize;
                new += (line.kind != '-') as usize;
            }
        }
        let longest = file.hunks.iter().flat_map(|h| &h.lines).map(|l| l.text.chars().map(|c| if c == '\t' { 4 } else { 1 }).sum()).max().unwrap_or(0);
        let top = self.list.logical_scroll_top();
        self.list.reset(rows.len());
        if self.drawn.is_some() {
            self.list.scroll_to(top);
        }
        self.drawn = Some(Rc::new(Drawn { file, rows, longest }));
        self.raw = Some(found);
        self.picked.clear();
    }
}

impl Scm {
    fn act_on_hunk(&mut self, repo: &str, h: usize, verb: Verb, window: &mut Window, cx: &mut Context<Self>) {
        let Some(drawn) = self.hunks.drawn.clone() else { return };
        let Some(patch) = drawn.file.hunks.get(h).and_then(|hunk| patch_for(&drawn.file, hunk, self.hunks.picked.get(&h), verb != Verb::Stage)) else { return };
        let body = json!({"patch": patch, "cached": verb != Verb::Discard, "reverse": verb != Verb::Stage, "repo": repo});
        if verb != Verb::Discard {
            return self.write("apply", body, cx);
        }
        // The other two are one press from undone.
        let this = cx.entity().downgrade();
        super::parts::confirm("Discard this change?", "It is thrown away from the working tree. This cannot be undone.", "Discard", true, window, cx, move |_, cx| {
            let _ = this.update(cx, |this, cx| this.write("apply", body.clone(), cx));
        });
    }

    fn hunk_head(&self, drawn: &Drawn, h: usize, shown: &Shown, over: bool, c: &Colors, cx: &mut Context<Self>) -> Stateful<Div> {
        let count = self.hunks.picked.get(&h).map_or(0, BTreeSet::len);
        let what = match count {
            0 => "hunk".to_string(),
            1 => "1 line".into(),
            n => format!("{n} lines"),
        };
        let key = |verb: Verb, label: String, look: Look, cx: &mut Context<Self>| {
            let repo = shown.place.repo().to_string();
            button(SharedString::from(format!("{label}-{h}-{over}")), label).look(look).dim(Dim::Xs).h(px(22.)).font_family(FONT).disabled(self.busy).on_click(cx.listener(move |this, _, window, cx| this.act_on_hunk(&repo, h, verb, window, cx)))
        };
        row()
            .id(("hunk", h * 2 + over as usize))
            .h(px(28.))
            .w_full()
            .gap(px(8.))
            .px(px(12.))
            .border_y_1()
            .border_color(c.border)
            .bg(crate::theme::mix(c.muted, 100., c.background))
            .text_size(px(12.))
            .text_color(c.muted_fg)
            .child(div().flex_1().min_w_0().truncate().font_family(MONO).child(drawn.file.hunks[h].header.clone()))
            .when(shown.acts, |d| {
                d.when(!shown.staged && !shown.untracked, |d| d.child(key(Verb::Discard, format!("Discard {what}"), Look::Danger, cx)))
                    .child(if shown.staged { key(Verb::Unstage, format!("Unstage {what}"), Look::Outline, cx) } else { key(Verb::Stage, format!("Stage {what}"), Look::Outline, cx) })
            })
    }

    fn hunk_line(&self, drawn: &Drawn, n: usize, shown: &Shown, width: f32, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let Some(&(h, line)) = drawn.rows.get(n) else { return div().into_any_element() };
        let Some((at, old, new)) = line else { return div().w(px(width)).child(self.hunk_head(drawn, h, shown, false, c, cx)).into_any_element() };
        let line = &drawn.file.hunks[h].lines[at];
        let on = self.hunks.picked.get(&h).is_some_and(|p| p.contains(&at));
        let (tone, sign) = match line.kind {
            '+' => (Some(c.success), "+"),
            '-' => (Some(c.destructive), "-"),
            _ => (None, ""),
        };
        let number = |n: usize| div().flex_shrink_0().w(px(36.)).h_full().pr(px(4.)).bg(c.muted.opacity(0.5)).text_right().text_color(c.muted_fg).child(if n == 0 { String::new() } else { n.to_string() });
        let ground = if on { Some(c.tint.opacity(0.18)) } else { tone.map(|t| t.opacity(0.1)) };
        div()
            .id(("line", n))
            .flex()
            .w_full()
            .h(px(20.))
            .line_height(px(20.))
            .when_some(ground, |d, g| d.bg(g))
            .child(number(old))
            .child(number(new).border_r_1().border_color(c.border))
            .child(row().flex_shrink_0().justify_center().w(px(16.)).text_color(tone.unwrap_or(c.muted_fg)).child(if on { icon(i!("check"), 11., c.tint).into_any_element() } else { sign.into_any_element() }))
            .child(div().whitespace_nowrap().pr(px(12.)).child(line.text.replace('\t', "    ")))
            .when(shown.acts && line.changed(), |d| {
                d.cursor_pointer().hover(|s| s.bg(c.hover)).on_click(cx.listener(move |this, _, _, cx| {
                    let picked = this.hunks.picked.entry(h).or_default();
                    if !picked.remove(&at) {
                        picked.insert(at);
                    }
                    if picked.is_empty() {
                        this.hunks.picked.remove(&h);
                    }
                    cx.notify();
                }))
            })
            .into_any_element()
    }

    /// The diff pane.
    pub(super) fn diff_pane(&mut self, shown: Option<Shown>, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let Some(shown) = shown else { return div().p(px(12.)).child(nothing(None, "Pick a file to see its changes.", c)).into_any_element() };
        self.hunks.read(&shown.route, cx);
        let place = shown.place.clone();
        // A tab has said all of this over it.
        let page = col().size_full().min_h_0().when(!self.desk, |d| d.child(
            toolbar(c)
                .px(px(12.))
                .gap(px(8.))
                .child(div().id("diff-path").flex_1().min_w_0().truncate().font_family(MONO).text_size(px(12.)).when_some(shown.from.clone(), |d, from| d.tooltip(crate::ui::tip_of(format!("{from} to {}", shown.path)))).child(shown.path.clone()))
                .child(button("full-diff", "Full diff").glyph(i!("external-link")).look(Look::Ghost).dim(Dim::Xs).tip("Open the whole file as a side-by-side diff").on_click(cx.listener(move |this, _, _, cx| this.full_diff(place.clone(), cx)))),
        ));
        if let Some(error) = failed(&shown.route, cx) {
            return page.child(div().p(px(12.)).child(trouble("copy-diff-error", error, c))).into_any_element();
        }
        let Some(drawn) = self.hunks.drawn.clone() else {
            return page.child(col().p(px(12.)).gap(px(8.)).children((0..5usize).map(|n| skeleton(("diff-line", n), 180. + ((n * 97) % 240) as f32, 12., c)))).into_any_element();
        };
        if drawn.file.hunks.is_empty() {
            let words = if drawn.file.binary { "Binary file - no text to show." } else { "No changes." };
            return if drawn.file.binary || drawn.file.head.is_empty() {
                page.child(div().p(px(12.)).child(nothing(None, words, c))).into_any_element()
            } else {
                page.child(div().px(px(12.)).py(px(16.)).font_family(MONO).text_size(px(12.)).line_height(px(17.)).text_color(c.muted_fg).children(drawn.file.head.iter().map(|l| div().child(l.clone())))).into_any_element()
            };
        }
        let room = self.diff_room.width();
        let wide = (drawn.longest as f32 * 7.4 + 104.).max(room);
        let (lines, at) = (drawn.clone(), shown.clone());
        let rows = list(self.hunks.list.clone(), cx.processor(move |this, n: usize, _, cx| {
            let c = colors(cx);
            this.hunk_line(&lines, n, &at, room.max(200.), &c, cx)
        }));
        // The heading of the hunk being read stays at the top.
        let top = self.hunks.list.logical_scroll_top();
        let over = drawn.rows.get(top.item_ix).filter(|r| r.1.is_some() || top.offset_in_item > gpui_kit::px(0.)).map(|r| self.hunk_head(&drawn, r.0, &shown, true, c, cx).absolute().top_0().left_0());
        page.child(
            div()
                .relative()
                .flex_1()
                .min_h_0()
                .w_full()
                .overflow_hidden()
                .child(self.diff_room.measure(cx))
                .child(div().id("hunks").size_full().overflow_x_scroll().font_family(MONO).text_size(px(12.)).child(div().w(px(wide)).h_full().child(rows.size_full())))
                .children(over),
        )
        .into_any_element()
    }
}
