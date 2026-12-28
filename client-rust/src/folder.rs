//! A directory on the server, typed with its children offered under the box. What it offers and what
//! the keys do is the web client's `PathInput` (`client/src/components/ui/suggesting-input.tsx`).

use crate::{
    coming, i,
    motion::{Glider, Ground},
    pages::{failed, fetch},
    store::store,
    theme::{MONO, colors, px},
    ui::{self, col, icon, row},
};
use gpui_kit::{
    component::input::{self, InputEvent, InputState},
    prelude::FluentBuilder as _,
    *,
};
use serde_json::Value;
use std::{cell::Cell, rc::Rc};

/// The list's height where the window has the room, and the least it is cut to where it has not.
const TALL: f32 = 256.;
const LEAST: f32 = 96.;

/// "/home/me/pro" lists "/home/me/" and looks for "pro". Nothing typed lists the home directory.
fn split(value: &str) -> (&str, &str) {
    let value = value.trim();
    value.split_at(value.rfind('/').map_or(0, |at| at + 1))
}

fn listing(dir: &str) -> String {
    format!("/api/fs/list?path={}", crate::net::encode(dir))
}

/// The folders of a listing that start with what is typed: each one's name, and the path it stands for.
/// A hidden one is offered once its dot is typed.
fn offers(listing: &Value, prefix: &str) -> Vec<(String, String)> {
    let base = listing["cwd"].as_str().unwrap_or_default().trim_end_matches('/');
    let needle = prefix.to_lowercase();
    listing["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|e| e["type"] == "dir")
        .filter_map(|e| e["name"].as_str())
        .filter(|name| (!name.starts_with('.') || prefix.starts_with('.')) && name.to_lowercase().starts_with(&needle))
        .map(|name| (name.to_string(), format!("{base}/{name}/")))
        .collect()
}

pub struct FolderInput {
    input: Entity<InputState>,
    open: bool,
    /// The line the keys or the pointer are on. None until one is reached for, so Enter is still the form's.
    active: Option<usize>,
    /// The directory last asked for.
    dir: String,
    glider: Glider,
    scroll: ScrollHandle,
    place: Rc<Cell<Bounds<Pixels>>>,
}

impl FolderInput {
    pub fn new(value: String, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let input = cx.new(|cx| InputState::new(window, cx).placeholder("/home/me/project").default_value(value));
        cx.subscribe(&input, |this, _, event: &InputEvent, cx| match event {
            InputEvent::Focus => this.show(cx),
            InputEvent::Change => {
                this.active = None;
                if !this.open || this.dir != split(&this.text(cx)).0 {
                    this.show(cx);
                }
                cx.notify();
            }
            InputEvent::Blur => {
                this.close(cx);
            }
            _ => {}
        })
        .detach();
        cx.observe(&store(cx), |this, _, cx| if this.open { cx.notify() }).detach();
        Self { input, open: false, active: None, dir: String::new(), glider: Glider::default(), scroll: ScrollHandle::new(), place: Default::default() }
    }

    pub fn text(&self, cx: &App) -> String {
        self.input.read(cx).value().to_string()
    }

    /// Folders come and go behind the app's back, so a list that opens is asked for again.
    fn show(&mut self, cx: &mut Context<Self>) {
        self.open = true;
        self.active = None;
        self.dir = split(&self.text(cx)).0.to_string();
        self.scroll.set_offset(Point::default());
        let path = listing(&self.dir);
        store(cx).update(cx, |s, cx| s.invalidate(&[&path], cx));
        cx.notify();
    }

    /// Whether there was a list to close.
    fn close(&mut self, cx: &mut Context<Self>) -> bool {
        self.active = None;
        cx.notify();
        std::mem::take(&mut self.open)
    }

    fn found(&self, cx: &App) -> Vec<(String, String)> {
        let value = self.text(cx);
        let (dir, prefix) = split(&value);
        let path = listing(dir);
        let answer = fetch(&path, cx);
        if failed(&path, cx).is_some() { Vec::new() } else { answer.map(|v| offers(&v, prefix)).unwrap_or_default() }
    }

    fn walk(&mut self, down: bool, cx: &mut Context<Self>) {
        let count = self.found(cx).len();
        if count > 0 {
            let at = match (self.active, down) {
                (None, true) => 0,
                (None | Some(0), false) => count - 1,
                (Some(at), true) => (at + 1) % count,
                (Some(at), false) => (at - 1).min(count - 1),
            };
            self.active = Some(at);
            self.scroll.scroll_to_item(at);
            cx.notify();
        }
    }

    /// Write the folder in the box. The list stays, with what is inside that one.
    fn take(&mut self, at: usize, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some((_, path)) = self.found(cx).into_iter().nth(at) else { return false };
        self.input.update(cx, |i, cx| i.replace_all(path, window, cx));
        true
    }

    fn take_active(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.open && self.active.is_some_and(|at| self.take(at, window, cx)) {
            cx.stop_propagation();
        }
    }

    fn list(&self, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let value = self.text(cx);
        let blank = value.trim().is_empty();
        let path = listing(split(&value).0);
        let waiting = fetch(&path, cx).is_none() && failed(&path, cx).is_none();
        let found = self.found(cx);
        let none = found.is_empty();
        let below = f32::from(crate::platform::room(window).height - self.place.get().bottom()) - if blank { 52. } else { 20. };
        let lines = found.into_iter().enumerate().map(|(n, (name, _))| {
            let on = self.active == Some(n);
            row()
                .id(("folder", n))
                .role(Role::ListBoxOption)
                .aria_label(name.clone())
                .aria_selected(on)
                .relative()
                .w_full()
                .flex_shrink_0()
                .gap(px(10.))
                .px(px(10.))
                .py(px(if crate::platform::coarse() { 10. } else { 7. }))
                .cursor_pointer()
                .when(on, |d| d.child(self.glider.mark(n)))
                .on_mouse_move(cx.listener(move |this, _: &MouseMoveEvent, _, cx| {
                    if this.active != Some(n) {
                        this.active = Some(n);
                        cx.notify();
                    }
                }))
                .child(icon(i!("folder"), 16., if on { c.tint } else { c.muted_fg }))
                .child(div().flex_1().min_w_0().truncate().font_family(MONO).text_size(px(12.5)).line_height(px(18.)).child(name))
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.take(n, window, cx);
                }))
        });
        let lines: Vec<_> = lines.collect();
        let panel = col()
            .relative()
            .w_full()
            .rounded(px(16.))
            .border_1()
            .border_color(c.rim)
            .bg(c.popover)
            .shadow(ui::shadow_float(&c))
            .overflow_hidden()
            .child(self.glider.ground(Ground::new(c.lift, 10.)))
            .child(
                div().id("folders").role(Role::ListBox).aria_label("Folders on the server").flex().flex_col().p(px(5.)).max_h(gpui_kit::px(below.clamp(LEAST, TALL))).overflow_y_scroll().track_scroll(&self.scroll).children(lines).when(waiting, |d| d.children(coming::names("folder-coming", 5, px(32.), &c))).when(none && !waiting, |d| {
                    let words = if blank { "Type a path on the server." } else { "Nothing here." };
                    d.child(div().px(px(10.)).py(px(7.)).text_size(px(13.)).text_color(c.muted_fg).child(words))
                }),
            )
            .when(blank, |d| d.child(div().border_t_1().border_color(c.border).px(px(15.)).py(px(6.)).text_size(px(12.)).text_color(c.muted_fg).child("Listing the server's home directory.")));
        // Drawn after everything else, so neither the form's card nor the dialog it is in cuts it off.
        deferred(
            div()
                .absolute()
                .left_0()
                .right_0()
                .top(relative(1.))
                .mt(px(6.))
                .occlude()
                // Pressing a line leaves the caret, and so the list, where it is.
                .on_mouse_down(MouseButton::Left, |_, window, cx| {
                    window.prevent_default();
                    cx.stop_propagation();
                })
                .child(ui::enter("folder-list", 120, panel)),
        )
        .with_priority(1)
        .into_any_element()
    }
}

impl Render for FolderInput {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let place = self.place.clone();
        div()
            .relative()
            .w_full()
            .capture_action(cx.listener(|this, _: &input::MoveDown, _, cx| {
                if this.open { this.walk(true, cx) } else { this.show(cx) }
                cx.stop_propagation();
            }))
            .capture_action(cx.listener(|this, _: &input::MoveUp, _, cx| {
                if this.open {
                    this.walk(false, cx);
                    cx.stop_propagation();
                }
            }))
            .capture_action(cx.listener(|this, _: &input::Enter, window, cx| this.take_active(window, cx)))
            .capture_action(cx.listener(|this, _: &input::IndentInline, window, cx| this.take_active(window, cx)))
            .capture_action(cx.listener(|this, _: &input::Escape, _, cx| {
                if this.close(cx) {
                    cx.stop_propagation();
                }
            }))
            .child(canvas(move |bounds, _, _| place.set(bounds), |_, _, _, _| {}).absolute().inset_0())
            .child(ui::Input::new(&self.input).font_family(MONO).text_size(px(12.5)))
            .when(self.open, |d| d.child(self.list(window, cx)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use serde_json::json;

    #[test]
    fn what_follows_the_last_slash_is_looked_for_in_what_comes_before() {
        assert_eq!(split("/home/me/pro"), ("/home/me/", "pro"));
        assert_eq!(split(" /home/me/ "), ("/home/me/", ""));
        assert_eq!(split("pro"), ("", "pro"));
        assert_eq!(split(""), ("", ""));
    }

    #[test]
    fn folders_are_offered_by_how_they_start_and_hidden_ones_by_their_dot() {
        let here = json!({"cwd": "/srv", "entries": [{"name": "Agent", "type": "dir"}, {"name": "my-agent", "type": "dir"}, {"name": ".git", "type": "dir"}, {"name": "agent.md", "type": "file"}]});
        let names = |prefix: &str| offers(&here, prefix).into_iter().map(|o| o.0).collect::<Vec<_>>();
        assert_eq!(names(""), ["Agent", "my-agent"]);
        assert_eq!(names("ag"), ["Agent"]);
        assert_eq!(names("."), [".git"]);
        assert_eq!(offers(&here, "ag")[0].1, "/srv/Agent/");
        assert_eq!(offers(&json!({"cwd": "/", "entries": [{"name": "var", "type": "dir"}]}), "")[0].1, "/var/");
    }
}
