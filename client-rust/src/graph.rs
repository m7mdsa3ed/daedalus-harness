//! Every running thread as one graph: projects, the threads in them, and what each one started.

use crate::{
    dock::go,
    flow::{Edge, Flow, Life, Node, Rect},
    i,
    pages::{bar, tabs},
    route::Route,
    store::{Activity, store},
    theme::{colors, px},
    ui::{self, col, time},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use std::{collections::HashMap, rc::Rc};

#[derive(Clone, Copy, PartialEq)]
enum Scope {
    Active,
    NeedsYou,
    All,
}

pub struct Graph {
    scope: Scope,
    flow: Entity<Flow>,
}

const GAP_X: f32 = 84.;
const GAP_Y: f32 = 18.;

/// Lay a forest out left to right: a parent sits level with the middle of its children.
fn forest(sizes: &[(f32, f32)], links: &[(usize, usize)]) -> Vec<Rect> {
    let mut kids: Vec<Vec<usize>> = vec![Vec::new(); sizes.len()];
    let mut roots = vec![true; sizes.len()];
    for (a, b) in links {
        kids[*a].push(*b);
        roots[*b] = false;
    }
    fn place(n: usize, x: f32, next: &mut f32, sizes: &[(f32, f32)], kids: &[Vec<usize>], out: &mut [Rect]) {
        let (w, h) = sizes[n];
        let top = *next;
        for kid in &kids[n] {
            place(*kid, x + w + GAP_X, next, sizes, kids, out);
        }
        let y = match (kids[n].first(), kids[n].last()) {
            (Some(a), Some(b)) => ((out[*a].y + out[*b].y + out[*b].h) / 2. - h / 2.).max(top),
            _ => top,
        };
        out[n] = Rect { x, y, w, h };
        *next = next.max(y + h + GAP_Y);
    }
    let mut out = vec![Rect::default(); sizes.len()];
    let mut next = 0.;
    for root in (0..sizes.len()).filter(|n| roots[*n]) {
        place(root, 0., &mut next, sizes, &kids, &mut out);
        next += 22.;
    }
    out
}

impl Graph {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        Self { scope: Scope::Active, flow: cx.new(|_| Flow::new(true, window)) }
    }

    fn nodes(&self, cx: &App) -> (Vec<Node>, Vec<Edge>, HashMap<String, Route>) {
        let c = colors(cx);
        let shared = store(cx);
        let s = shared.read(cx);
        let state = |id: &str| s.session(id).map_or(Activity::Idle, |row| s.activity(row, cx));
        let keep = |a: Activity| match self.scope {
            Scope::Active => a != Activity::Idle,
            Scope::NeedsYou => matches!(a, Activity::Waiting | Activity::Failed),
            Scope::All => true,
        };
        let live = |row: &&crate::wire::Session| !row.draft && row.deleted_at.is_none();
        let (mut nodes, mut edges, mut routes) = (Vec::new(), Vec::new(), HashMap::new());
        let mut add = |route: Route, kind: String, label: String, text: String, state: Option<Activity>, from: Option<&str>| {
            let id = route.path();
            if let Some(from) = from {
                edges.push(Edge { from: from.into(), to: id.clone(), ..Default::default() });
            }
            let (glyph, life) = match state {
                None => (i!("folder"), Life::None),
                Some(Activity::Running | Activity::Opening) => (i!("loader-circle"), Life::Working),
                Some(Activity::Waiting) => (i!("circle-question-mark"), Life::Asking),
                Some(Activity::Failed) => (i!("circle-alert"), Life::Failed),
                Some(Activity::Idle) => (i!("daedalus"), Life::None),
            };
            let tone = match (state, from.is_some()) { (None, _) => c.kind_other, (Some(Activity::Idle), _) => c.muted_fg, _ => c.kind_harness };
            nodes.push(Node { id: id.clone(), label, text, glyph: Some(glyph), tone: Some(tone), kind, life, ..Default::default() });
            routes.insert(id.clone(), route);
            id
        };
        for project in &s.projects {
            let own: Vec<_> = s.sessions.iter().filter(live).filter(|t| t.project_id == project.id && t.parent_session_id.is_none()).collect();
            let shown: Vec<_> = own.into_iter().filter(|t| keep(state(&t.id)) || s.sessions.iter().filter(live).any(|k| k.parent_session_id.as_ref() == Some(&t.id) && keep(state(&k.id)))).take(40).collect();
            if shown.is_empty() {
                continue;
            }
            let root = add(Route::Project(project.id.clone()), "Project".into(), project.name.clone(), ui::plural(shown.len(), "thread"), None, None);
            for thread in shown {
                let at = add(Route::Thread(thread.id.clone()), "Thread".into(), thread.title.clone(), format!("{} \u{b7} {}", s.model_label(thread), time::age(thread.activity_at())), Some(state(&thread.id)), Some(&root));
                for kid in s.sessions.iter().filter(live).filter(|k| k.parent_session_id.as_ref() == Some(&thread.id)).filter(|k| keep(state(&k.id))).take(12) {
                    let kind = match (&kid.child_run_name, kid.child_kind.as_deref()) { (Some(run), Some("workflow")) => run.clone(), (_, Some("ask")) => "Ask".into(), _ => "Subagent".into() };
                    add(Route::Thread(kid.id.clone()), kind, kid.title.clone(), format!("{} \u{b7} {}", s.model_label(kid), time::age(kid.activity_at())), Some(state(&kid.id)), Some(&at));
                }
            }
        }
        (nodes, edges, routes)
    }
}

impl Render for Graph {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let (nodes, edges, routes) = self.nodes(cx);
        let count = nodes.iter().filter(|n| n.kind != "Project").count();
        let none = nodes.is_empty();
        let words = match self.scope {
            Scope::Active => ("Nothing is running", "Threads show up here while they work or wait on you."),
            Scope::NeedsYou => ("Nothing needs you", "A thread that asks for an answer shows up here."),
            Scope::All => ("No threads yet", "Start one from a new tab."),
        };
        self.flow.update(cx, |flow, cx| {
            let pick = Rc::new(move |id: &str, e: &ClickEvent, window: &mut Window, cx: &mut App| {
                if let Some(route) = routes.get(id) {
                    go(route.clone(), e, window, cx);
                }
            });
            flow.show(nodes, edges, false, Some(forest), Some(pick), cx);
        });
        col()
            .size_full()
            .child(
                bar(&c)
                    .child(tabs("scope", self.scope, &[("Active", Scope::Active), ("Needs you", Scope::NeedsYou), ("All", Scope::All)], &c, cx, |this, v, _| this.scope = v))
                    .child(div().text_size(px(13.)).text_color(c.muted_fg).child(ui::plural(count, "thread"))),
            )
            .child(div().flex_1().min_h_0().w_full().when(none, |d| d.child(ui::empty(i!("network"), words.0, words.1, &c))).when(!none, |d| d.child(self.flow.clone())))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_parent_sits_between_its_children_and_none_overlap() {
        let r = forest(&[(100., 60.); 5], &[(0, 1), (1, 2), (1, 3), (0, 4)]);
        assert_eq!(r[1].y, (r[2].y + r[3].y) / 2.);
        assert_eq!(r[4].x, r[1].x);
        assert!(r[3].y >= r[2].y + 60. && r[4].y >= r[3].y + 60.);
        // One that is taller than what hangs on it pushes the next aside.
        let r = forest(&[(100., 200.), (100., 20.), (100., 40.)], &[(0, 1)]);
        assert!(r[2].y >= r[0].y + 200.);
    }
}
