//! A project's file, edited where it is drawn. The text of an edit is kept with the drafts and not in
//! here, so another tab or a look at the preview loses nothing.
//!
//! A save is a write at the version the file was read at. When somebody wrote it since, the server
//! refuses, and that is said with the two ways out. An untouched file follows the disk; an edited one
//! says that the disk moved, and waits.

use super::{
    parts::{Tone, message, nothing, toolbar, trouble, why},
    state::{Draft, Drafts, Moved, Typed, Watch, drafts, watch_of},
};
use crate::{
    net::encode,
    store::store,
    theme::{MONO, colors, px},
    ui::{Dim, Look, button, col, skeleton},
};
use gpui_kit::{
    component::input::{Editor, EditorState, InputEvent, Position},
    prelude::FluentBuilder as _,
    *,
};
use serde_json::{Value, json};
use std::time::Duration;

enum Load {
    Reading,
    Ready,
    /// There is no text to edit, and why.
    Cannot(&'static str),
    Failed(String),
}

pub struct FileEditor {
    /// What is said and offered over the text is somebody else's to draw.
    pub bare: bool,
    /// The caret goes in once there is a text for it.
    caret: bool,
    project: String,
    path: String,
    load: Load,
    editor: Option<Entity<EditorState>>,
    line: Option<usize>,
    saving: bool,
    /// The last save was refused: the file is not what was read.
    conflict: bool,
    /// The disk moved on under an edit.
    moved: bool,
    gone: bool,
    error: Option<String>,
    drafts: Entity<Drafts>,
    asking: Option<Task<()>>,
    _watch: Entity<Watch>,
}

fn unreadable(file: &Value) -> Option<&'static str> {
    if file["tooLarge"] == true {
        Some("This file is too large to edit.")
    } else {
        file["content"].is_null().then_some("This is a binary file, so there is nothing to edit.")
    }
}

impl FileEditor {
    pub fn new(project: String, root: &str, path: String, line: Option<usize>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let (drafts, watch) = (drafts(cx), watch_of(&project, root, &path, cx));
        cx.observe(&drafts, |_, _, cx| cx.notify()).detach();
        cx.subscribe_in(&watch, window, |this, _, moved: &Moved, window, cx| {
            if moved.touches(&this.path) && matches!(this.load, Load::Ready) {
                this.ask(window, cx);
            }
        })
        .detach();
        let mut this = Self { bare: false, caret: false, project, path, load: Load::Reading, editor: None, line, saving: false, conflict: false, moved: false, gone: false, error: None, drafts, asking: None, _watch: watch };
        // Only an edit is worth more than the disk, which may have moved on while nobody had this open.
        if this.drafts.read(cx).dirty(&this.project, &this.path) {
            this.ready(window, cx);
            this.ask(window, cx);
        } else {
            this.reload(window, cx);
        }
        this
    }

    fn held(&self, cx: &App) -> Option<Draft> {
        self.drafts.read(cx).get(&self.project, &self.path).cloned()
    }

    fn keep(&self, draft: Draft, cx: &mut Context<Self>) {
        self.drafts.update(cx, |d, cx| {
            if d.put(&self.project, &self.path, draft) {
                cx.notify();
            }
            cx.emit(Typed { project: self.project.clone(), path: self.path.clone() });
        });
    }

    fn route(&self, what: &str) -> String {
        format!("/api/projects/{}/{what}?path={}", self.project, encode(&self.path))
    }

    /// There is a draft: put it in an editor.
    fn ready(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.load = Load::Ready;
        let Some(held) = self.held(cx) else { return };
        if let Some(editor) = &self.editor {
            if editor.read(cx).value() != held.text {
                editor.update(cx, |e, cx| e.set_value(held.text, window, cx));
            }
        } else {
            let editor = cx.new(|cx| EditorState::new(window, cx).language(crate::tools::language(&self.path)).line_number(true).soft_wrap(true).searchable(true).default_value(held.text));
            cx.subscribe(&editor, |this, editor, event: &InputEvent, cx| {
                if !matches!(event, InputEvent::Change) {
                    return;
                }
                let text = editor.read(cx).value();
                this.drafts.update(cx, |d, cx| {
                    let Some(turned) = d.write(&this.project, &this.path, text) else { return };
                    if turned {
                        cx.notify();
                    }
                    cx.emit(Typed { project: this.project.clone(), path: this.path.clone() });
                });
            })
            .detach();
            cx.observe(&editor, |_, _, cx| cx.notify()).detach();
            self.editor = Some(editor);
        }
        if std::mem::take(&mut self.caret) {
            self.focus(window, cx);
        }
        if let Some(line) = self.line.take() {
            self.go(line, window, cx);
        }
        cx.notify();
    }

    /// Put the caret in the text, now or when it is there.
    pub fn focus(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        match &self.editor {
            Some(editor) => editor.update(cx, |e, cx| e.focus(window, cx)),
            None => self.caret = true,
        }
    }

    /// The line and the column the caret is on, counted from one.
    pub fn caret(&self, cx: &App) -> Option<(u32, u32)> {
        let at = self.editor.as_ref()?.read(cx).cursor_position();
        Some((at.line + 1, at.character + 1))
    }

    pub fn saving(&self) -> bool {
        self.saving
    }

    /// Land on a line, counted from one.
    pub fn go(&mut self, line: usize, window: &mut Window, cx: &mut Context<Self>) {
        match &self.editor {
            Some(editor) => {
                let editor = editor.clone();
                // The caret is brought into sight by where the lines are, so they have to be there.
                window.on_next_frame(move |window, cx| editor.update(cx, |e, cx| e.set_cursor_position(Position { line: line.saturating_sub(1) as u32, character: 0 }, window, cx)));
                cx.notify();
            }
            None => self.line = Some(line),
        }
    }

    /// What is on disk becomes the text, whatever was typed.
    fn reload(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.error = None;
        let route = self.route("file");
        let call = store(cx).update(cx, |s, cx| s.call("GET", &route, None, cx));
        cx.spawn_in(window, async move |this, cx| {
            let result = call.await;
            let _ = this.update_in(cx, |this, window, cx| {
                match result {
                    Ok(file) => match unreadable(&file) {
                        Some(reason) => this.load = Load::Cannot(reason),
                        None => {
                            let text = SharedString::from(file["content"].as_str().unwrap_or_default().to_string());
                            this.keep(Draft { base: text.clone(), text, version: file["version"].as_str().unwrap_or_default().into() }, cx);
                            (this.conflict, this.moved, this.gone) = (false, false, false);
                            this.ready(window, cx);
                        }
                    },
                    Err(error) if matches!(this.load, Load::Reading) => this.load = Load::Failed(why(&error)),
                    Err(error) => this.error = Some(why(&error)),
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// Something happened to this path. Only a version that is not the one held is news.
    fn ask(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let route = self.route("file-stat");
        self.asking = Some(cx.spawn_in(window, async move |this, cx| {
            cx.background_executor().timer(Duration::from_millis(200)).await;
            let Ok(call) = this.update(cx, |_, cx| store(cx).update(cx, |s, cx| s.call("GET", &route, None, cx))) else { return };
            let result = call.await;
            let _ = this.update_in(cx, |this, window, cx| {
                match result {
                    Ok(stat) => {
                        let Some(held) = this.held(cx) else { return };
                        if stat["version"].as_str() == Some(&held.version) || this.saving {
                            return;
                        }
                        if held.dirty() { this.moved = true } else { this.reload(window, cx) }
                    }
                    Err(error) => this.gone |= error.status == 404,
                }
                cx.notify();
            });
        }));
    }

    pub fn save(&mut self, force: bool, cx: &mut Context<Self>) {
        let Some(held) = self.held(cx).filter(|h| !self.saving && (force || h.dirty())) else { return };
        (self.saving, self.error) = (true, None);
        let route = self.route("file");
        let body = json!({"content": held.text.to_string(), "expectedVersion": held.version, "force": force});
        let call = store(cx).update(cx, |s, cx| s.call("PUT", &route, Some(body), cx));
        cx.spawn(async move |this, cx| {
            let result = call.await;
            let _ = this.update(cx, |this, cx| {
                this.saving = false;
                match result {
                    Ok(stat) => {
                        // Typing went on meanwhile: what was written is the new base, and no more.
                        let text = this.held(cx).map_or_else(|| held.text.clone(), |now| now.text);
                        this.keep(Draft { text, base: held.text, version: stat["version"].as_str().unwrap_or_default().into() }, cx);
                        (this.conflict, this.moved, this.gone) = (false, false, false);
                        let stale = ["tree", "git/status", "git/diff"].map(|r| format!("/api/projects/{}/{r}", this.project));
                        store(cx).update(cx, |s, cx| s.invalidate(&stale.each_ref().map(String::as_str), cx));
                    }
                    Err(error) if error.status == 409 => this.conflict = true,
                    Err(error) => this.error = Some(why(&error)),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    pub fn revert(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(held) = self.held(cx) else { return };
        self.keep(Draft { text: held.base.clone(), ..held }, cx);
        self.ready(window, cx);
    }
}

impl Render for FileEditor {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let page = col().size_full().min_h_0();
        match &self.load {
            Load::Reading => return page.child(div().p(px(12.)).child(skeleton("reading", 900., 256., &c))),
            Load::Cannot(reason) => return page.child(div().p(px(10.)).child(nothing(None, *reason, &c))),
            Load::Failed(words) => return page.child(div().p(px(10.)).child(trouble("copy-failed", words.clone(), &c))),
            Load::Ready => {}
        }
        let dirty = self.drafts.read(cx).dirty(&self.project, &self.path);
        let says = if self.gone { "Deleted or renamed on disk" } else if dirty { "Unsaved changes" } else { "Saved - Ctrl/Cmd+S to save" };
        let act = |id: &'static str, label: &'static str, f: fn(&mut Self, &mut Window, &mut Context<Self>), cx: &mut Context<Self>| button(id, label).look(Look::Outline).dim(Dim::Xs).on_click(cx.listener(move |this, _, window, cx| f(this, window, cx))).into_any_element();
        let notice = |d: Div, body: Div| d.child(div().p(px(6.)).child(body));
        // The app's own find is bound everywhere, so in here it is this file that is searched.
        page.on_action(cx.listener(|this, _: &crate::keys::FindInThread, _, cx| {
            if let Some(editor) = &this.editor {
                editor.update(cx, |e, cx| e.open_search(false, cx));
            }
        }))
        .on_key_down(cx.listener(|this, e: &KeyDownEvent, _, cx| {
            if e.keystroke.key == "s" && e.keystroke.modifiers.secondary(cx) {
                cx.stop_propagation();
                this.save(false, cx);
            }
        }))
        .when(!self.bare, |d| d.child(
            toolbar(&c)
                .text_size(px(12.))
                .child(div().flex_1().min_w_0().truncate().text_color(c.muted_fg).child(says))
                .child(button("revert", "Revert").look(Look::Ghost).dim(Dim::Xs).tip("Put back the text as it was last saved").disabled(!dirty || self.saving).on_click(cx.listener(|this, _, window, cx| this.revert(window, cx))))
                .child(button("save", "Save").look(Look::Primary).dim(Dim::Xs).busy(self.saving).disabled(!dirty).on_click(cx.listener(|this, _, _, cx| this.save(false, cx)))),
        ))
        .when(self.conflict, |d| {
            notice(d, message(Tone::Warn, Some("The file changed on disk"), "Someone wrote this file since it was opened. Reload takes what is on disk and drops your edits; Overwrite saves yours over it.", vec![act("reload", "Reload", Self::reload, cx), act("overwrite", "Overwrite", |t, _, cx| t.save(true, cx), cx)], &c))
        })
        .when(self.moved && !self.conflict, |d| {
            notice(d, message(Tone::Info, Some("Changed on disk"), "This file was written while you have unsaved edits. Saving will ask before it writes over it.", vec![act("reload-moved", "Reload", Self::reload, cx)], &c))
        })
        .when(self.gone, |d| {
            notice(d, message(Tone::Warn, Some("This file is gone"), "It was deleted or renamed outside this panel. Your text is still here.", vec![act("write-again", "Write it again", |t, _, cx| t.save(true, cx), cx)], &c))
        })
        .when_some(self.error.clone(), |d, words| notice(d, trouble("copy-error", words, &c)))
        .children(self.editor.as_ref().map(|editor| div().flex_1().min_h_0().w_full().py(px(4.)).font_family(MONO).text_size(px(12.5)).child(Editor::new(editor).appearance(false).bordered(false).h(relative(1.)))))
    }
}
