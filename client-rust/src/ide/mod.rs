//! A project's files and its source control, as one panel that stands on its own or beside a thread.
//!
//! `Ide::page` is the panel in a tab of its own, `Ide::beside` the one for a dock next to a thread.
//! Both fit whatever width they are given.

mod commit;
mod compare;
mod editor;
mod files;
mod history;
mod hunks;
mod lanes;
mod locations;
mod nav;
mod office;
mod panes;
pub mod parts;
mod patch;
pub mod preview;
mod scm;
mod state;
mod tree;
mod working;

use crate::store::store;
use gpui_kit::*;

#[derive(Clone, Debug, PartialEq)]
pub enum Section {
    /// The project's tree and its open files, with this one in front.
    Files(Option<String>),
    Changes,
}

enum View {
    /// A tab that came back before the server had said whose this id is.
    Waiting { _heard: Subscription },
    Files(Entity<files::Files>),
    Changes(Entity<scm::Scm>),
}

pub struct Ide(View);

impl Ide {
    /// In a tab of its own. The address follows the file in front.
    pub fn page(project: String, section: Section, window: &mut Window, cx: &mut Context<Self>) -> Self {
        Self::make(project, None, files::Seat::Page, section, window, cx)
    }

    /// Beside a thread: its own checkout is the one that is looked at, and the files it had open are
    /// kept with it.
    pub fn beside(thread: &str, section: Section, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let (project, checkout) = whose(thread, cx);
        Self::make(project, checkout, files::Seat::Beside(thread.into()), section, window, cx)
    }

    /// A thread's changes or a project's, by the id of either.
    pub fn changes(id: &str, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let known = |id: &str, cx: &App| {
            let shared = store(cx);
            let store = shared.read(cx);
            store.session(id).is_some() || store.project(id).is_some()
        };
        if !known(id, cx) {
            let id = id.to_string();
            return Self(View::Waiting { _heard: cx.observe_in(&store(cx), window, move |this, _, window, cx| {
                if matches!(this.0, View::Waiting { .. }) && known(&id, cx) {
                    *this = Self::changes(&id, window, cx);
                    cx.notify();
                }
            }) });
        }
        let (project, checkout) = whose(id, cx);
        Self::make(project, checkout, files::Seat::Page, Section::Changes, window, cx)
    }

    fn make(project: String, checkout: Option<String>, seat: files::Seat, section: Section, window: &mut Window, cx: &mut Context<Self>) -> Self {
        Self(match section {
            Section::Files(file) => View::Files(cx.new(|cx| files::Files::new(project, file, seat, window, cx))),
            Section::Changes => View::Changes(cx.new(|cx| scm::Scm::new(project, checkout, window, cx))),
        })
    }

    /// Point it at another file.
    pub fn show(&mut self, file: Option<String>, window: &mut Window, cx: &mut Context<Self>) {
        if let View::Files(files) = &self.0 {
            files.update(cx, |f, cx| f.show(file, window, cx));
        }
    }

    /// The question to ask before this is closed, when there are edits in it nobody saved.
    fn unsaved(&self, cx: &App) -> Option<(String, Vec<String>)> {
        let View::Files(files) = &self.0 else { return None };
        let files = files.read(cx);
        Some((files.project().to_string(), files.unsaved(cx))).filter(|(_, paths)| !paths.is_empty())
    }
}

/// The project behind an id, and the checkout of its own that a thread has.
fn whose(id: &str, cx: &App) -> (String, Option<String>) {
    let shared = store(cx);
    let session = shared.read(cx).session(id);
    session.map_or((id.to_string(), None), |s| (s.project_id.clone(), s.worktree.as_ref().map(|w| w.path.clone()).filter(|p| !p.is_empty())))
}

/// Whether this is a page of files with edits nobody has saved.
pub fn unsaved(view: &AnyView, cx: &App) -> bool {
    view.clone().downcast::<Ide>().is_ok_and(|ide| ide.read(cx).unsaved(cx).is_some())
}

/// Ask before a page goes that has unsaved edits in it, and then do it. False when there is nothing
/// to ask.
pub fn ask_before_closing(view: &AnyView, window: &mut Window, cx: &mut App, close: impl Fn(&mut Window, &mut App) + 'static) -> bool {
    let Some((project, paths)) = view.clone().downcast::<Ide>().ok().and_then(|ide| ide.read(cx).unsaved(cx)) else { return false };
    let names = paths.iter().map(|p| nav::name(p)).collect::<Vec<_>>().join(", ");
    let (title, has) = if paths.len() == 1 { ("Close with an unsaved file?".to_string(), "has") } else { (format!("Close with {} unsaved files?", paths.len()), "have") };
    parts::confirm(title, format!("{names} {has} changes that are not saved."), "Discard changes", true, window, cx, move |window, cx| {
        state::drafts(cx).update(cx, |d, cx| {
            paths.iter().for_each(|p| d.forget(&project, p));
            cx.notify();
        });
        close(window, cx);
    });
    true
}

/// A path as the repository has it, as the project's own routes want it.
fn working_path(repo: &str, path: &str) -> String {
    nav::join(repo, path)
}

impl Render for Ide {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div().size_full().child(match &self.0 {
            View::Waiting { .. } => Empty.into_any_element(),
            View::Files(files) => files.clone().into_any_element(),
            View::Changes(scm) => scm.clone().into_any_element(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    struct Stand(AnyView, f32);
    impl Render for Stand {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            div().w(px(self.1)).h(px(600.)).child(self.0.clone())
        }
    }

    /// Mounted beside a thread or in a tab, and however narrow, it draws with nothing to show yet.
    #[gpui_kit::test]
    fn every_way_in_draws_at_every_width(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::init(cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        for width in [300., 500., 700., 1200.] {
            for section in [Section::Files(None), Section::Files(Some("src/main.rs".into())), Section::Changes] {
                for beside in [true, false] {
                    let section = section.clone();
                    let (_, cx) = cx.add_window_view(move |window, cx| {
                        let ide = cx.new(|cx| if beside { Ide::beside("thread", section, window, cx) } else { Ide::page("project".into(), section, window, cx) });
                        Stand(ide.into(), width)
                    });
                    cx.run_until_parked();
                }
            }
            let (_, cx) = cx.add_window_view(move |window, cx| Stand(cx.new(|cx| crate::library::Library::new(window, cx)).into(), width));
            cx.run_until_parked();
        }
    }
}
