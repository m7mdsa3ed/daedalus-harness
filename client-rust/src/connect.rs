//! Reaching a server: the first screen, and what stands in for the app when it cannot run.

use crate::theme::px;
use crate::{
    compat::Compat,
    i,
    platform,
    store::{Connection, store},
    theme::{SCRIPT, colors},
    ui::{self, Look, button, col, icon, row},
};
use crate::ui::Input;
use gpui_kit::{
    component::input::{InputEvent, InputState},
    prelude::FluentBuilder as _,
    *,
};

pub struct Connect {
    url: Entity<InputState>,
    token: Entity<InputState>,
    busy: bool,
    error: Option<String>,
}

impl Connect {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let url = cx.new(|cx| InputState::new(window, cx).placeholder("http://localhost:4001").default_value(platform::default_server_url()));
        let token = cx.new(|cx| InputState::new(window, cx).placeholder("Printed when the server starts").masked(true));
        for input in [&url, &token] {
            cx.subscribe(input, |this, _, event: &InputEvent, cx| {
                if matches!(event, InputEvent::PressEnter { .. }) {
                    this.connect(cx);
                }
            })
            .detach();
        }
        Self { url, token, busy: false, error: None }
    }

    fn connect(&mut self, cx: &mut Context<Self>) {
        let (url, token) = (self.url.read(cx).value().to_string(), self.token.read(cx).value().to_string());
        if self.busy || url.trim().is_empty() || token.trim().is_empty() {
            self.error = Some("Enter the server's address and its token.".into());
            return cx.notify();
        }
        self.busy = true;
        self.error = None;
        let added = store(cx).update(cx, |s, cx| s.add_server(url, token, cx));
        cx.spawn(async move |this, cx| {
            let result = added.await;
            let _ = this.update(cx, |this, cx| {
                this.busy = false;
                this.error = result.err();
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
}

impl Render for Connect {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let (above, under) = if cfg!(target_os = "android") { crate::platform::covered(window) } else { (0., 0.) };
        let label = |t: &'static str| div().text_size(px(13.)).font_weight(FontWeight::MEDIUM).child(t);
        col().size_full().items_center().justify_center().pt(gpui_kit::px(above)).pb(gpui_kit::px(under)).bg(c.chrome).child(ui::enter(
            "connect",
            560,
            col()
                .relative()
                .p(px(28.))
                .rounded(px(22.))
                .border_1()
                .border_color(c.rim)
                .bg(c.card)
                .shadow(ui::shadow_float(&c))
                .w(px(432.))
                .max_w(relative(0.92))
                .gap(px(18.))
                .child(row().gap(px(14.)).child(row().justify_center().size(px(48.)).rounded(px(15.)).bg(crate::theme::mix(c.card, 88., c.tint)).child(icon(i!("daedalus"), 26., c.tint))).child(div().font_family(SCRIPT).text_size(px(30.)).line_height(px(36.)).child("Daedalus")))
                .child(div().text_color(c.muted_fg).line_height(px(20.)).child("Connect to your harness server. Its address and token are kept on this device."))
                .child(col().gap(px(6.)).child(label("Server")).child(Input::new(&self.url)))
                .child(col().gap(px(6.)).child(label("Token")).child(Input::new(&self.token).mask_toggle()))
                .when_some(self.error.clone(), |d, e| d.child(ui::notice(i!("circle-x"), c.destructive, "Couldn't connect", e, &c)))
                .child(button("connect", "Connect").look(Look::Primary).dim(ui::Dim::Md).w_full().busy(self.busy).on_click(cx.listener(|this, _, _, cx| this.connect(cx)))),
        ))
    }
}

/// A server this build cannot talk to, or one that refused the token. Only a definite answer
/// blocks; being offline never does.
pub fn blocked(connection: &Connection, cx: &App) -> Option<AnyElement> {
    let c = colors(cx);
    let (title, detail, code) = match connection {
        Connection::Refused(why) => ("The server rejected this token", why.clone(), None),
        Connection::Incompatible(Compat::ServerOld) => ("This server needs an update", "It is older than this app can work with. Update it on the machine it runs on:".into(), Some("git pull && pnpm pm2:start")),
        Connection::Incompatible(_) => ("This app needs an update", "The server is newer than this app can work with. Install the latest version of the app.".into(), None),
        _ => return None,
    };
    let update = matches!(connection, Connection::Incompatible(why) if *why != Compat::ServerOld).then(|| (crate::update::says(cx), crate::update::control(cx)));
    let (news, update) = update.unwrap_or_default();
    let id = store(cx).read(cx).server().map(|s| s.id.clone()).unwrap_or_default();
    Some(
        col()
            .size_full()
            .items_center()
            .justify_center()
            .gap(px(12.))
            .child(ui::empty(i!("plug-zap"), title, detail, &c).py(px(0.)))
            .when_some(code, |d, code| d.child(ui::chip(code, &c)))
            .children(news.map(|news| div().text_size(px(13.)).text_color(c.muted_fg).child(news)))
            .child(
                row()
                    .gap(px(8.))
                    .children(update)
                    .child(button("again", "Try again").look(Look::Primary).on_click(|_, _, cx| store(cx).update(cx, |s, cx| s.connect(cx))))
                    .child(button("forget", "Use another server").look(Look::Outline).on_click(move |_, _, cx| store(cx).update(cx, |s, cx| s.remove_server(&id, cx)))),
            )
            .into_any_element(),
    )
}
