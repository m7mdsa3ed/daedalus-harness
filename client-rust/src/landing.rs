//! The New tab page: a draft's composer, and the ways to everywhere else.

use crate::theme::px;
use crate::{
    dock::{self, go},
    i,
    route::Route,
    store::{Connection, store},
    theme::{colors},
    thread::ThreadView,
    ui::{self, Look, button, col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};

pub struct Landing {
    draft: Option<(String, Entity<ThreadView>)>,
}

impl Landing {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let mut this = Self { draft: None };
        this.mint(window, cx);
        cx.observe_in(&store(cx), window, |this, shared, window, cx| {
            this.mint(window, cx);
            // Its first message was taken, so this tab is that thread now.
            if let Some((id, _)) = &this.draft {
                let store = shared.read(cx);
                let started = store.session(id).is_none_or(|s| !s.draft) || store.open_thread(id).is_some_and(|t| t.read(cx).data.turn_active);
                if started {
                    let route = Route::Thread(id.clone());
                    this.draft = None;
                    window.defer(cx, move |window, cx| dock::navigate(route, false, window, cx));
                }
            }
            cx.notify();
        })
        .detach();
        this
    }

    fn mint(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let shared = store(cx);
        let ready = {
            let s = shared.read(cx);
            s.connection == Connection::Online && !s.projects.is_empty() && !s.profiles.is_empty()
        };
        if self.draft.is_none() && ready {
            // An unsent draft with nothing in it is the one to use again.
            let spare = shared.read(cx).sessions.iter().find(|s| s.draft && crate::platform::storage_get(&format!("daedalus.draft.{}", s.id)).is_none()).map(|s| s.id.clone());
            let id = spare.or_else(|| shared.update(cx, |s, cx| s.new_draft(None, cx)));
            self.draft = id.map(|id| (id.clone(), cx.new(|cx| ThreadView::new(id, window, cx))));
        }
    }
}

impl Render for Landing {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let shared = store(cx);
        let s = shared.read(cx);
        let page = col().id("landing").size_full().overflow_y_scroll().items_center().justify_center().px(px(16.)).pb(px(24.));
        let Some((_, thread)) = &self.draft else {
            if s.connection != Connection::Online || (s.projects.is_empty() && s.profiles.is_empty()) {
                return page.child(ui::spinner(20., c.muted_fg));
            }
            // First run, measured: what is missing is what is offered.
            let step = |n: &'static str, done: bool, title: &'static str, detail: &'static str, to: Route| {
                ui::setting(title, detail, &c, if done { icon(i!("circle-check"), 18., c.success).into_any_element() } else { button(n, "Set up").look(Look::Primary).on_click(move |e, window, cx| go(to.clone(), e, window, cx)).into_any_element() }).into_any_element()
            };
            return page.child(
                col().w_full().max_w(px(520.)).gap(px(20.)).child(icon(i!("daedalus"), 32., c.foreground)).child(div().text_size(px(24.)).font_weight(FontWeight::MEDIUM).child("Set up Daedalus")).child(ui::rows(&c, vec![
                    step("setup-project", !s.projects.is_empty(), "Add a project", "A folder on the server for agents to work in.", Route::Settings("projects".into())),
                    step("setup-profile", s.profiles.iter().any(|p| !p.is_virtual), "Add a profile", "Where models come from: a provider and its key.", Route::Settings("profiles".into())),
                ])),
            );
        };
        let projects: Vec<(String, String)> = s.projects.iter().take(8).map(|p| (p.id.clone(), p.name.clone())).collect();
        let mut recent: Vec<&crate::wire::Session> = s.sessions.iter().filter(|t| t.is_listed() && t.deleted_at.is_none() && t.closed_at.is_none() && t.hidden_at.is_none()).collect();
        recent.sort_by_key(|t| std::cmp::Reverse(t.activity_at()));
        let recent: Vec<(String, String, String, String, String)> = recent.into_iter().take(4).map(|t| (t.id.clone(), t.title.clone(), t.project_id.clone(), s.project(&t.project_id).map_or(String::new(), |p| p.name.clone()), ui::time::age(t.activity_at()))).collect();
        let head = |says: &'static str| div().px(px(10.)).pb(px(4.)).text_size(px(12.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(says);
        page.child(
            col()
                .w_full()
                .max_w(crate::theme::composer_width())
                .child(div().h(px(310.)).child(thread.clone()))
                .when(!recent.is_empty(), |d| {
                    d.child(ui::enter_after("landing-recent", 9, 520, col().relative().mt(px(20.)).child(head("Recent")).children(recent.into_iter().enumerate().map(|(n, (id, title, home, project, age))| {
                        row()
                            .id(("recent", n))
                            .h(px(36.))
                            .px(px(10.))
                            .gap(px(10.))
                            .rounded(px(10.))
                            .cursor_pointer()
                            .hover(|s| s.bg(c.hover))
                            .child(ui::project_face(&home, 18., cx))
                            .child(div().flex_1().min_w_0().truncate().child(title))
                            .child(div().flex_shrink_0().text_size(px(12.5)).text_color(c.muted_fg).child(project))
                            .child(div().flex_shrink_0().w(px(36.)).text_right().text_size(px(12.)).text_color(c.muted_fg).child(age))
                            .on_click(move |e, window, cx| go(Route::Thread(id.clone()), e, window, cx))
                    }))))
                })
                .child(ui::enter_after("landing-projects", 11, 520, col().relative().mt(px(20.)).child(head("Projects")).child(row().flex_wrap().gap(px(8.)).px(px(10.)).pt(px(4.)).children(projects.into_iter().map(|(id, name)| {
                    button(SharedString::from(format!("project-{id}")), name.clone()).look(Look::Outline).dim(ui::Dim::Md).content(ui::project_face(&id, 18., cx)).on_click(move |e, window, cx| go(Route::Project(id.clone()), e, window, cx))
                }))))),
        )
    }
}
