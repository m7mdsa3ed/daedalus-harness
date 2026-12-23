//! The window's own caption, where the app draws it: the empty parts of the header rows drag the
//! window, and its three keys sit in the top corner over them. On a Mac and wherever a Linux
//! desktop decorates its windows, this is nothing at all.

use crate::theme::px;
use crate::{i, platform, theme::{self, Colors}, ui::{self, Glyph, icon, row}};
use gpui_kit::{prelude::FluentBuilder as _, *};

const KEY: f32 = 42.;
const WINDOWS: bool = cfg!(target_os = "windows");

/// Whether this window leaves its caption to the app.
pub fn own(window: &Window) -> bool {
    !platform::IS_WEB && !window.is_fullscreen() && (WINDOWS || matches!(window.window_decorations(), Decorations::Client { .. }))
}

/// What the header in the corner leaves free for the keys.
pub fn room(window: &Window) -> Pixels {
    if own(window) { px(KEY * 3.) } else { px(0.) }
}

/// Give an empty stretch of a header to the window: drag it to move, click twice to fill the screen.
pub fn grip(el: Div, window: &Window) -> Div {
    if !own(window) {
        return el;
    }
    // Windows moves, snaps and maximizes by itself once it is told that this is a caption.
    el.window_control_area(WindowControlArea::Drag).when(!WINDOWS, |d| {
        d.on_mouse_down(MouseButton::Left, |event, window, _| if event.click_count == 2 { window.zoom_window() } else { window.start_window_move() })
            .on_mouse_down(MouseButton::Right, |event, window, _| window.show_window_menu(event.position))
    })
}

/// Minimize, maximize and close. Each reaches the edge of the window, so the corner itself closes it.
pub fn keys(inset: bool, window: &Window, c: &Colors) -> Option<Div> {
    if !own(window) {
        return None;
    }
    let edge = if inset { 8. } else { 0. };
    let active = window.is_window_active();
    let full = window.is_maximized();
    let each = |id: &'static str, glyph: Glyph, area: WindowControlArea, act: fn(&mut Window)| {
        let close = matches!(area, WindowControlArea::Close);
        let (bg, tone) = if close { (c.destructive.opacity(0.9), white()) } else { (c.hover, c.foreground) };
        let group: SharedString = format!("caption-{id}").into();
        row()
            .id(id)
            .group(group.clone())
            .window_control_area(area)
            .w(px(KEY) + gpui_kit::px(if close { edge } else { 0. }))
            .h_full()
            .pt(gpui_kit::px(edge))
            .when(close, |d| d.pr(gpui_kit::px(edge)))
            .justify_center()
            // Windows acts on its own caption keys; elsewhere the click is ours.
            .when(!WINDOWS, |d| d.on_click(move |_, window, _| act(window)))
            .child(
                row()
                    .justify_center()
                    .w(px(34.))
                    .h(px(28.))
                    .rounded(px(8.))
                    .group_hover(group.clone(), move |s| s.bg(bg))
                    .child(icon(glyph, 14., if active { c.foreground } else { c.muted_fg }).group_hover(group, move |s| s.text_color(tone))),
            )
    };
    Some(
        ui::row()
            .absolute()
            .top_0()
            .right_0()
            .h(theme::header_h() + gpui_kit::px(edge))
            .child(each("minimize", i!("minus"), WindowControlArea::Min, |w| w.minimize_window()))
            .child(each("maximize", if full { i!("copy") } else { i!("square") }, WindowControlArea::Max, |w| w.zoom_window()))
            .child(each("close-window", i!("x"), WindowControlArea::Close, |w| w.remove_window())),
    )
}

/// The header of a page that has none of its own. It ends where the keys start: Windows asks the first area it finds.
pub fn band(window: &Window) -> Option<Div> {
    own(window).then(|| grip(div().absolute().top_0().left_0().right(room(window)).h(theme::header_h()), window))
}
