//! The one route table: a tab's path to the page it draws, and what the pages share.

use crate::theme::px;
use crate::{
    i,
    route::Route,
    store::store,
    theme::{Colors, colors},
    ui::{self, Dim, Glyph, Look, button, col, row},
};
use crate::float::Item;
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::Value;
use std::rc::Rc;

pub fn view(route: &Route, window: &mut Window, cx: &mut App) -> AnyView {
    match route.clone() {
        Route::NewTab => cx.new(|cx| crate::landing::Landing::new(window, cx)).into(),
        Route::Thread(id) => cx.new(|cx| crate::thread_dock::ThreadDock::new(id, window, cx)).into(),
        Route::Settings(section) => cx.new(|cx| crate::settings::Settings::new(section, window, cx)).into(),
        Route::Project(id) => cx.new(|cx| crate::project::ProjectPage::new(id, cx)).into(),
        Route::Board(id) => cx.new(|cx| crate::board::Board::new(id, window, cx)).into(),
        Route::Signals(place) => cx.new(|cx| crate::signals::Signals::new(place, cx)).into(),
        Route::Inbox => cx.new(|cx| crate::inbox::Inbox::new(cx)).into(),
        Route::Notice(id) => cx.new(|cx| crate::signals::notice::Notice::new(id, cx)).into(),
        Route::Report(key) => cx.new(|cx| crate::inbox::Report::new(key, cx)).into(),
        Route::Graph => cx.new(|cx| crate::graph::Graph::new(window, cx)).into(),
        Route::Files(project, file) => cx.new(|cx| crate::ide::Ide::page(project, crate::ide::Section::Files(file), window, cx)).into(),
        Route::Changes(id) => cx.new(|cx| crate::ide::Ide::changes(&id, window, cx)).into(),
        Route::Terminal(project) => cx.new(|cx| crate::terminal::Terminal::new(crate::terminal::Spec { project, ..Default::default() }, window, cx)).into(),
        Route::Shell(project, shell) => cx.new(|cx| crate::terminal::Terminal::new(crate::terminal::Spec { project, shell: Some(shell), ..Default::default() }, window, cx)).into(),
        Route::Browser(project) => cx.new(|cx| crate::browser::Browser::new(project, None, None, window, cx)).into(),
        Route::Calls(id) => cx.new(|cx| crate::trace::Trace::new(id, false, cx)).into(),
        Route::Turn(id, turn) => cx.new(|cx| crate::changes::Turn::new(id, turn, cx)).into(),
        Route::Missing(path) => cx.new(|_| Missing(path)).into(),
    }
}

/// Whether all of a page scrolls, so it can go on under the strip over it. It asks `panel::cover`
/// how far down it starts.
pub fn runs_under(route: &Route) -> bool {
    matches!(route, Route::Thread(_) | Route::Settings(_) | Route::Project(_) | Route::Inbox | Route::Report(_))
}

/// Whether a finger can pull a page down to have it read again. In a shell, a browser, the graph and the
/// builder a finger moves what is in them, and a thread is pulled part by part.
pub fn pulls(route: &Route) -> bool {
    match route {
        Route::Thread(_) | Route::Terminal(_) | Route::Shell(..) | Route::Browser(_) | Route::Graph | Route::Missing(_) => false,
        Route::Signals(place) => !crate::signals::builds(place.as_deref()),
        _ => true,
    }
}

/// Move a page that stands for several paths, without rebuilding it.
pub fn repoint(view: &AnyView, route: &Route, window: &mut Window, cx: &mut App) {
    match route.clone() {
        Route::Settings(section) => {
            if let Ok(page) = view.clone().downcast::<crate::settings::Settings>() {
                page.update(cx, |page, cx| page.show(section, window, cx));
            }
        }
        Route::Board(id) => {
            if let Ok(page) = view.clone().downcast::<crate::board::Board>() {
                page.update(cx, |page, cx| page.show(id, window, cx));
            }
        }
        Route::Signals(place) => {
            if let Ok(page) = view.clone().downcast::<crate::signals::Signals>() {
                page.update(cx, |page, cx| page.show(place, cx));
            }
        }
        Route::Files(_, file) => {
            if let Ok(page) = view.clone().downcast::<crate::ide::Ide>() {
                page.update(cx, |page, cx| page.show(file, window, cx));
            }
        }
        _ => {}
    }
}

struct Missing(String);

impl Render for Missing {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        col().size_full().justify_center().child(ui::empty(i!("circle-question-mark"), "Nothing here", format!("There is no page at {}.", self.0), &c))
    }
}

/// A GET route's answer as it stands. The first read asks, and so does a read of a stale one.
pub fn fetch(path: &str, cx: &App) -> Option<Rc<Value>> {
    let shared = store(cx);
    let query = shared.read(cx).peek(path);
    if query.is_none_or(|q| q.wants()) {
        let path = path.to_string();
        cx.spawn(async move |cx| cx.update(|cx| store(cx).update(cx, |s, cx| { s.ensure(&path, cx); }))).detach();
    }
    query.and_then(|q| q.value.clone())
}

/// One thing a thread is marked with.
#[derive(Clone, Debug, PartialEq)]
pub struct Tag {
    pub title: String,
    pub glyph: ui::Glyph,
}

/// What a thread is marked with, in the order it was put on. Trash and the hidden list say
/// `deleted` and `hidden` themselves, and a tag nobody defines any more is not drawn.
pub fn tags_of(s: &crate::wire::Session, cx: &App) -> Vec<Tag> {
    if s.tag_ids.is_empty() && s.closed_at.is_none() {
        return Vec::new();
    }
    fetch("/api/thread-tags", cx).map(|v| tags_in(&s.tag_ids, s.closed_at.is_some(), &v)).unwrap_or_default()
}

fn tags_in(held: &[String], closed: bool, vocabulary: &Value) -> Vec<Tag> {
    let known = vocabulary.as_array().map(Vec::as_slice).unwrap_or_default();
    let also = (closed && !held.iter().any(|id| id == "closed")).then_some("closed");
    held.iter()
        .map(String::as_str)
        .chain(also)
        .filter(|id| !matches!(*id, "deleted" | "hidden"))
        .filter_map(|id| known.iter().find(|t| t["id"] == *id))
        .filter_map(|t| Some(Tag { title: t["title"].as_str()?.to_string(), glyph: tag_glyph(t["icon"].as_str().unwrap_or_default()) }))
        .collect()
}

/// Which tag of the vocabulary a thread stands under when a list is split by them: the first put on,
/// which is the one its row names. What is read off its dates is not one, nor a tag nobody defines.
pub fn home_tag(held: &[String], known: &[Value]) -> Option<usize> {
    held.iter().filter(|id| !matches!(id.as_str(), "deleted" | "hidden" | "closed")).find_map(|id| known.iter().position(|t| t["id"] == id.as_str()))
}

/// The icon a tag names, as `TAG_ICONS` in the web client has them.
fn tag_glyph(name: &str) -> ui::Glyph {
    match name {
        "trash" => i!("trash"),
        "eye-off" => i!("eye-off"),
        "archive" => i!("archive"),
        "check" => i!("circle-check"),
        "zap" => i!("zap"),
        "github" => i!("git-pull-request"),
        "bug" => i!("bug"),
        _ => i!("tag"),
    }
}

/// Why a route has nothing to show.
pub fn failed(path: &str, cx: &App) -> Option<String> {
    store(cx).read(cx).peek(path).and_then(|q| q.error.clone())
}

/// What stands in for a list that has not arrived, or will not. `shape` is the bars of one that is on its way
/// (`coming`), as what comes will stand there.
pub fn waiting(path: &str, shape: impl IntoElement, c: &Colors, cx: &App) -> AnyElement {
    match failed(path, cx) {
        Some(error) => {
            let path = path.to_string();
            lost("Couldn't load this", error, c, move |cx| store(cx).update(cx, |s, cx| s.invalidate(&[&path], cx)))
        }
        None => shape.into_any_element(),
    }
}

/// What stands where threads would when the list of them did not load.
pub fn unlisted(c: &Colors) -> AnyElement {
    lost("Couldn't load the threads", String::new(), c, |cx| store(cx).update(cx, |s, cx| s.refresh_sessions(cx)))
}

fn lost(title: &'static str, why: String, c: &Colors, again: impl Fn(&mut App) + 'static) -> AnyElement {
    col()
        .items_center()
        .gap(px(4.))
        .child(ui::empty(i!("circle-alert"), title, why, c))
        .child(button("retry", "Try again").look(Look::Outline).on_click(move |_, _, cx| again(cx)))
        .into_any_element()
}

/// A band of controls over a page that fills its tab.
pub fn bar(c: &Colors) -> Div {
    row().w_full().flex_shrink_0().h(crate::theme::fit(48., 52.)).px(px(12.)).gap(px(6.)).border_b_1().border_color(c.border)
}

/// A menu button that shows what is picked and offers the rest.
pub fn picker<V: 'static>(
    id: impl Into<ElementId>,
    current: impl Into<SharedString>,
    glyph: Option<Glyph>,
    choices: Vec<(SharedString, Value, bool)>,
    cx: &Context<V>,
    done: impl Fn(&mut V, &Value, &mut Window, &mut Context<V>) + 'static,
) -> AnyElement {
    let this = cx.entity().downgrade();
    let done = Rc::new(done);
    button(id, current)
        .max_w_full()
        .look(Look::Ghost)
        .dim(Dim::Sm)
        .trailing(i!("chevron-down"))
        .when_some(glyph, |b, g| b.glyph(g))
        .menu(move |menu, _, _| {
            // A long list is looked through by name.
            let menu = if choices.len() > 9 { menu.search("Find one") } else { menu };
            choices.iter().fold(menu, |menu, (label, value, on)| {
                let (this, done, value) = (this.clone(), done.clone(), value.clone());
                menu.item(Item::new(label.clone()).checked(*on).on_click(move |_, window, cx| {
                    let _ = this.update(cx, |this, cx| done(this, &value, window, cx));
                }))
            })
        })
        .into_any_element()
}

/// A run of tabs over a page's sections.
pub fn tabs<T: Copy + PartialEq + 'static, V: 'static>(id: &'static str, current: T, choices: &[(&'static str, T)], _: &Colors, cx: &Context<V>, pick: fn(&mut V, T, &mut Context<V>)) -> ui::Segmented {
    let values: Vec<T> = choices.iter().map(|c| c.1).collect();
    let on = values.iter().position(|v| *v == current).unwrap_or(0);
    let this = cx.entity().downgrade();
    ui::segmented(id, choices.iter().map(|c| c.0), on, move |n, _, cx| {
        let _ = this.update(cx, |this, cx| {
            pick(this, values[n], cx);
            cx.notify();
        });
    })
}

/// A unified diff, line by line.
pub fn patch(id: impl Into<ElementId>, text: &str, c: &Colors) -> Stateful<Div> {
    patch_with(id, text, c, |_| None)
}

/// The same, with controls at the head of each hunk, by its place in the diff.
pub fn patch_with(id: impl Into<ElementId>, text: &str, c: &Colors, controls: impl Fn(usize) -> Option<AnyElement>) -> Stateful<Div> {
    let mut hunk = 0;
    let (mut old, mut new) = (0usize, 0usize);
    let mut lines: Vec<AnyElement> = Vec::new();
    let mut body = false;
    for line in text.lines() {
        if let Some(at) = line.strip_prefix("@@ -") {
            body = true;
            let first = |s: &str| s.split([',', ' ']).next().and_then(|n| n.parse().ok()).unwrap_or(0);
            old = first(at);
            new = at.split_once('+').map_or(0, |(_, rest)| first(rest));
            let own = controls(hunk);
            hunk += 1;
            lines.push(row().group("hunk").px(px(12.)).py(px(2.)).gap(px(6.)).bg(c.muted.opacity(0.6)).text_color(c.muted_fg).child(div().flex_1().min_w_0().truncate().child(line.to_string())).children(own).into_any_element());
            continue;
        }
        if !body {
            continue;
        }
        if line.starts_with("diff --git") {
            body = false;
            continue;
        }
        let (sign, tone, number) = match line.as_bytes().first() {
            Some(b'+') => {
                new += 1;
                ("+", Some(c.success), new - 1)
            }
            Some(b'-') => {
                old += 1;
                ("-", Some(c.destructive), old - 1)
            }
            Some(b'\\') => continue,
            _ => {
                old += 1;
                new += 1;
                (" ", None, new - 1)
            }
        };
        lines.push(
            row()
                .items_start()
                .w_full()
                .when_some(tone, |d, t| d.bg(t.opacity(0.1)))
                .child(div().w(px(48.)).flex_shrink_0().pr(px(10.)).text_right().text_color(c.muted_fg.opacity(0.7)).child(number.to_string()))
                .child(div().w(px(16.)).flex_shrink_0().text_color(tone.unwrap_or(c.muted_fg)).child(sign))
                .child(div().flex_1().min_w_0().child(StyledText::new(line.get(1..).unwrap_or_default().to_string())))
                .into_any_element(),
        );
        if lines.len() > 1_500 {
            lines.push(div().px(px(12.)).py(px(4.)).text_color(c.muted_fg).child("The rest of this diff is not drawn.").into_any_element());
            break;
        }
    }
    div().id(id).w_full().overflow_y_scroll().py(px(6.)).font_family(crate::theme::MONO).text_size(px(12.)).line_height(px(19.)).children(lines)
}

#[cfg(test)]
mod tests {
    use super::{home_tag, tags_in};
    use crate::i;
    use serde_json::json;

    #[test]
    fn a_thread_is_marked_in_the_order_its_tags_were_put_on() {
        let known = json!([
            {"id": "deleted", "title": "Deleted", "icon": "trash"},
            {"id": "closed", "title": "Closed", "icon": "archive"},
            {"id": "github", "title": "GitHub", "icon": "github"},
            {"id": "mine", "title": "Mine", "icon": "unheard-of"},
        ]);
        let held = ["mine", "gone", "deleted", "github"].map(String::from);
        let drawn: Vec<_> = tags_in(&held, true, &known).into_iter().map(|t| (t.title, t.glyph)).collect();
        assert_eq!(drawn, [("Mine".to_string(), i!("tag")), ("GitHub".into(), i!("git-pull-request")), ("Closed".into(), i!("archive"))]);
        // The server may say it is closed as well as when.
        assert_eq!(tags_in(&["closed".into()], true, &known).len(), 1);
    }

    #[test]
    fn a_thread_stands_under_the_first_tag_somebody_put_on_it() {
        let known = [json!({"id": "closed", "title": "Closed"}), json!({"id": "github", "title": "GitHub"}), json!({"id": "mine", "title": "Mine"})];
        let home = |held: &[&str]| home_tag(&held.iter().map(|id| id.to_string()).collect::<Vec<_>>(), &known);
        assert_eq!(home(&["closed", "gone", "mine", "github"]), Some(2));
        assert_eq!(home(&["closed", "gone"]), None);
        assert_eq!(home(&[]), None);
    }
}
