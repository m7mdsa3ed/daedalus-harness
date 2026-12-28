//! The assistant beside the canvas: a conversation about this signal that sees the draft as it is.
//! What it proposes comes as a card, and nothing of it is in the draft until the card is applied.

use super::{
    bits::hint,
    changes::{self, Change, Does, Group, PROPOSAL, tool_of},
    chat::Chat,
    dialogs,
    edits::on_canvas,
    form,
    ink::Ink,
    keep::trouble,
    model::{list, text},
    said,
    state::Builder,
};
use crate::{
    chips::press,
    coming,
    float::{self, Contextual as _, From, Item},
    i,
    net::{self, encode},
    openui::Say,
    pages,
    platform::{load_json, new_id, now_ms, save_json, storage_get, storage_set},
    store::{Tone, store},
    theme::{MONO, colors, px},
    ui::{self, Button, Dim, Look, button, col, icon, key, row},
};
use futures::StreamExt;
use gpui_kit::{component::input::{InputEvent, Textarea, TextareaState}, prelude::FluentBuilder as _, *};
use serde_json::{Value, json};
use std::{collections::{BTreeMap, HashMap}, rc::Rc, time::Duration};

const HELPER: &str = "/api/helpers/signal-copilot/sessions";
const STARTERS: [&str; 3] = ["Explain what this signal does, step by step.", "Find problems in this signal and propose fixes.", "Add a retry with a 10 minute wait when a step fails."];
/// Changes a card shows before the rest is folded away.
const SHOWN: usize = 6;

pub struct Copilot {
    builder: Entity<Builder>,
    /// The conversation on screen. A new one has no row on the server until its first message.
    session: Option<String>,
    opening: bool,
    chat: Chat,
    running: bool,
    since: i64,
    input: Entity<TextareaState>,
    /// What became of each proposal, by its first call, kept on this device.
    cards: BTreeMap<String, String>,
    applying: Option<String>,
    refused: HashMap<String, String>,
    unfolded: std::collections::HashSet<String>,
    /// Whether an applied one is still in the draft, for the draft it was looked up in.
    there: HashMap<String, (Rc<Value>, Rc<Value>, bool)>,
    scroll: ScrollHandle,
    /// It stays at the end as more is written, until the reader goes up.
    pinned: bool,
    stream: Option<Task<()>>,
    _tick: Option<Task<()>>,
}

impl Copilot {
    pub fn new(builder: &Entity<Builder>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.observe(builder, |_, _, cx| cx.notify()).detach();
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        let input = cx.new(|cx| TextareaState::new(window, cx).auto_grow(1, 10).submit_on_enter(true).placeholder("Describe a change or ask about this signal\u{2026}"));
        cx.subscribe_in(&input, window, |this, _, e: &InputEvent, window, cx| match e {
            InputEvent::PressEnter { shift: false, .. } => this.send(window, cx),
            InputEvent::Change => cx.notify(),
            _ => {}
        })
        .detach();
        let signal = builder.read(cx).id.clone();
        let mut this = Self {
            builder: builder.clone(),
            session: None,
            opening: false,
            chat: Chat::default(),
            running: false,
            since: 0,
            input,
            cards: load_json(&format!("daedalus.signal-assistant.cards.{signal}")).unwrap_or_default(),
            applying: None,
            refused: HashMap::new(),
            unfolded: Default::default(),
            there: HashMap::new(),
            scroll: ScrollHandle::new(),
            pinned: true,
            stream: None,
            _tick: None,
        };
        let last = storage_get(&this.place(cx)).filter(|s| !s.is_empty());
        this.open(last, cx);
        this
    }

    /// Where the device keeps which conversation was open.
    fn place(&self, cx: &App) -> String {
        let server = store(cx).read(cx).server().map(|s| s.id.clone()).unwrap_or_default();
        format!("daedalus.signal-assistant.{server}.{}", self.builder.read(cx).id)
    }
    fn list_path(&self, cx: &App) -> String {
        format!("{HELPER}?scope={}", encode(&format!("signal:{}", self.builder.read(cx).id)))
    }

    /// Show a conversation, or a new one.
    fn open(&mut self, id: Option<String>, cx: &mut Context<Self>) {
        storage_set(&self.place(cx), id.as_deref());
        (self.stream, self._tick, self.running, self.pinned) = (None, None, false, true);
        self.chat = Chat::default();
        self.session = id.clone();
        self.opening = id.is_some();
        cx.notify();
        let Some(id) = id else { return self.first(cx) };
        let read = store(cx).update(cx, |s, cx| s.call("GET", &format!("/api/helper-sessions/{}", encode(&id)), None, cx));
        cx.spawn(async move |this, cx| {
            let answer = read.await;
            let _ = this.update(cx, |t, cx| {
                if t.session.as_deref() != Some(&id) {
                    return;
                }
                t.opening = false;
                match answer {
                    Ok(v) => {
                        t.chat = Chat::new(list(&v, "messages").to_vec());
                        t.scroll.scroll_to_bottom();
                        if v["session"]["activeRunId"].is_string() {
                            t.join(id, cx)
                        } else {
                            t.first(cx)
                        }
                    }
                    // It was pruned, or went with something that was deleted.
                    Err(_) => t.open(None, cx),
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// What the page was opened to ask.
    fn first(&mut self, cx: &mut Context<Self>) {
        let this = cx.weak_entity();
        // The builder may be what is drawing this now.
        cx.defer(move |cx| {
            let _ = this.update(cx, |t, cx| {
                if let Some(words) = t.builder.update(cx, |b, _| b.ask.take()) {
                    t.say(words, cx)
                }
            });
        });
    }

    fn send(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let words = self.input.read(cx).value().trim().to_string();
        if words.is_empty() || self.running || self.opening {
            return;
        }
        self.input.update(cx, |i, cx| i.set_value("", window, cx));
        self.say(words, cx)
    }

    fn say(&mut self, words: String, cx: &mut Context<Self>) {
        let Some(server) = store(cx).read(cx).server().cloned().filter(|_| !self.running) else { return };
        let id = new_id();
        self.chat.ask(id.clone(), &words);
        self.begin(cx);
        let b = self.builder.read(cx);
        let (signal, name) = (b.id.clone(), text(b.signal(), "name").to_string());
        // Each message carries the draft as it is when it is sent, saved or not.
        let data = json!({"draft": {"definition": **b.def(), "settings": **b.settings()}});
        let body = json!({"message": {"id": id, "role": "user", "parts": [{"type": "text", "text": words}]}, "data": data});
        let session = self.session.clone();
        self.stream = Some(cx.spawn(async move |this, cx| {
            let id = match session {
                Some(id) => id,
                None => match net::api(&server, "POST", HELPER, Some(json!({"scope": format!("signal:{signal}"), "signalId": signal, "title": name}))).await {
                    Ok(made) => text(&made["session"], "id").to_string(),
                    Err(e) => {
                        let _ = this.update(cx, |t, cx| t.over(Some(e.to_string()), cx));
                        return;
                    }
                },
            };
            let _ = this.update(cx, |t, cx| {
                t.session = Some(id.clone());
                storage_set(&t.place(cx), Some(&id));
            });
            Self::listen(this, net::stream(server, format!("/api/helper-sessions/{}/messages", encode(&id)), body), cx).await;
        }));
    }

    /// Take up an answer that was running already.
    fn join(&mut self, id: String, cx: &mut Context<Self>) {
        let Some(server) = store(cx).read(cx).server().cloned() else { return };
        self.begin(cx);
        self.stream = Some(cx.spawn(async move |this, cx| {
            Self::listen(this, net::stream_joined(server, format!("/api/helper-sessions/{}/stream", encode(&id))), cx).await;
        }));
    }

    async fn listen(this: WeakEntity<Self>, mut parts: futures::channel::mpsc::UnboundedReceiver<Result<Value, net::ApiError>>, cx: &mut AsyncApp) {
        while let Some(part) = parts.next().await {
            let going = this.update(cx, |t, cx| match part {
                Ok(part) => {
                    if t.chat.take(&part) {
                        t.follow();
                        cx.notify();
                    }
                    true
                }
                Err(e) => {
                    t.over(Some(e.to_string()), cx);
                    false
                }
            });
            if !going.unwrap_or(false) {
                return;
            }
        }
        let _ = this.update(cx, |t, cx| t.over(None, cx));
    }

    fn begin(&mut self, cx: &mut Context<Self>) {
        (self.running, self.since, self.pinned) = (true, now_ms(), true);
        self.scroll.scroll_to_bottom();
        // The clock of the line under it.
        self._tick = Some(cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_secs(1)).await;
                if this.update(cx, |_, cx| cx.notify()).is_err() {
                    return;
                }
            }
        }));
        cx.notify();
    }
    fn over(&mut self, why: Option<String>, cx: &mut Context<Self>) {
        (self.running, self._tick) = (false, None);
        if why.is_some() {
            self.chat.error = why;
        }
        // Its turn moves a conversation to the top of the list.
        let path = self.list_path(cx);
        store(cx).update(cx, |s, cx| s.invalidate(&[&path], cx));
        self.follow();
        cx.notify();
    }
    fn stop(&mut self, cx: &mut Context<Self>) {
        if let Some(id) = &self.session {
            let path = format!("/api/helper-sessions/{}/cancel", encode(id));
            store(cx).update(cx, |s, cx| s.write("POST", &path, Some(json!({})), &[], "Couldn't stop it", cx));
        }
        self.stream = None;
        self.over(None, cx);
    }
    fn follow(&self) {
        if self.pinned {
            self.scroll.scroll_to_bottom();
        }
    }

    fn fill(&self, words: String, window: &mut Window, cx: &mut App) {
        self.input.update(cx, |i, cx| {
            i.set_value(words, window, cx);
            i.focus(window, cx)
        });
    }

    // ---- proposals ----

    fn mark(&mut self, card: &str, what: &str, cx: &mut Context<Self>) {
        self.cards.insert(card.into(), what.into());
        save_json(&format!("daedalus.signal-assistant.cards.{}", self.builder.read(cx).id), &self.cards);
        cx.notify();
    }

    fn apply(&mut self, card: String, ops: Vec<Value>, cx: &mut Context<Self>) {
        self.applying = Some(card.clone());
        self.refused.remove(&card);
        cx.notify();
        let call = self.builder.update(cx, |b, cx| b.apply(ops.into(), cx));
        cx.spawn(async move |this, cx| {
            let result = call.await;
            let _ = this.update(cx, |t, cx| {
                t.applying = None;
                cx.notify();
                match result {
                    Ok(v) => {
                        t.mark(&card, "applied", cx);
                        let touched = list(&v, "touched").iter().filter_map(Value::as_str).map(str::to_string).collect();
                        t.builder.update(cx, |b, cx| b.show_cards(touched, cx));
                    }
                    Err(why) => {
                        t.refused.insert(card, why);
                    }
                }
            });
        })
        .detach();
    }

    /// An applied proposal can be undone, or go with a version that is put back.
    fn stands(&mut self, card: &str, ops: &[Value], cx: &App) -> bool {
        let b = self.builder.read(cx);
        let (def, settings) = (b.def(), b.settings());
        if let Some((d, s, on)) = self.there.get(card).filter(|(d, s, _)| Rc::ptr_eq(d, def) && Rc::ptr_eq(s, settings)) {
            let _ = (d, s);
            return *on;
        }
        let on = on_canvas(def, settings, ops);
        self.there.insert(card.into(), (def.clone(), settings.clone(), on));
        on
    }

    fn proposal(&mut self, g: &Group, ink: &Ink, cx: &mut Context<Self>) -> AnyElement {
        let c = ink.c;
        let refused = (!g.refused.is_empty()).then(|| {
            col().gap(px(4.)).px(px(4.)).children(g.refused.iter().map(|why| row().items_start().gap(px(6.)).text_size(px(12.)).line_height(px(17.)).text_color(c.muted_fg).child(div().pt(px(2.)).child(icon(i!("circle-alert"), 14., c.muted_fg))).child(div().min_w_0().child(format!("Proposal refused: {why}")))))
        });
        // Every call was refused, so there is only why. The model reads it too, and usually tries again.
        if g.parts.is_empty() {
            return refused.map(IntoElement::into_any_element).unwrap_or(Empty.into_any_element());
        }
        let ops = g.ops();
        let mark = self.cards.get(&g.key).cloned().unwrap_or_default();
        let stands = mark == "applied" && !ops.is_empty() && self.stands(&g.key, &ops, cx);
        let several = g.parts.len() > 1;
        let read: Vec<Vec<Change>> = g.parts.iter().map(|p| p.output.as_ref().map(|o| list(o, "changes").iter().filter_map(Value::as_str).map(changes::read).collect()).unwrap_or_default()).collect();
        let total: usize = read.iter().map(Vec::len).sum();
        let whole = self.unfolded.contains(&g.key);
        let look = |d: Does| match d {
            Does::Add => (i!("plus"), c.success, "add"),
            Does::Update => (i!("pencil"), c.warning, "update"),
            Does::Remove => (i!("minus"), c.destructive, "remove"),
            Does::Connect => (i!("link"), c.primary, "connect"),
            Does::Disconnect => (i!("unlink"), c.muted_fg, "disconnect"),
            Does::Set => (i!("settings"), c.muted_fg, "set"),
        };
        let id = |what: &str| SharedString::from(format!("{}-{what}", g.key));
        let tally = row().flex_wrap().gap_x(px(8.)).font_family(MONO).text_size(px(12.)).children(changes::ALL.into_iter().filter_map(|d| {
            let n = read.iter().flatten().filter(|x| x.does == d).count();
            let (glyph, tone, word) = look(d);
            (n > 0).then(|| row().id(id(word)).gap(px(2.)).text_color(tone).tooltip(ui::tip_of(format!("{n} {word}"))).child(icon(glyph, 12., tone)).child(n.to_string()))
        }));
        let pill = |words: &'static str, tone: Hsla, glyph: Option<ui::Glyph>| row().flex_shrink_0().gap(px(4.)).px(px(8.)).h(px(20.)).rounded_full().bg(tone.opacity(0.12)).text_size(px(12.)).font_weight(FontWeight::MEDIUM).text_color(tone).children(glyph.map(|g| icon(g, 12., tone))).child(words).into_any_element();
        let stand = match (g.settled, mark.as_str()) {
            (false, _) => ui::shimmer(id("preparing"), "Preparing", c.muted_fg).into_any_element(),
            (_, "applied") if stands => pill("Applied", c.success, Some(i!("check"))),
            (_, "applied") => pill("Not on canvas", c.warning, None),
            (_, "discarded") => pill("Discarded", c.muted_fg, None),
            _ => pill("Ready to apply", c.primary, None),
        };
        let line = |x: &Change| {
            let (glyph, tone, _) = look(x.does);
            let wire = matches!(x.does, Does::Connect | Does::Disconnect);
            row()
                .items_start()
                .min_w_0()
                .gap(px(8.))
                .py(px(4.))
                .child(row().justify_center().flex_shrink_0().size(px(20.)).rounded(px(6.)).bg(tone.opacity(0.12)).child(icon(glyph, 12., tone)))
                .child(row().flex_1().min_w_0().flex_wrap().gap_x(px(5.)).text_size(px(13.5)).line_height(px(20.)).child(div().min_w_0().font_weight(FontWeight::MEDIUM).when(wire, |d| d.font_family(MONO).text_size(px(12.))).when(x.does == Does::Remove, |d| d.line_through()).child(x.to.clone())).when(!x.how.is_empty(), |d| d.child(div().min_w_0().text_color(c.muted_fg).child(format!("\u{b7} {}", x.how)))))
        };
        let mut room = if whole { usize::MAX } else { SHOWN };
        let mut take = |all: &[Change]| {
            let n = all.len().min(room);
            room -= n;
            all[..n].iter().map(line).collect::<Vec<_>>()
        };
        let body = if several {
            let last = g.parts.len() - 1;
            col().gap(px(8.)).children(g.parts.iter().enumerate().map(|(n, p)| {
                let rows = take(&read[n]);
                div()
                    .relative()
                    .pl(px(28.))
                    .when(n < last, |d| d.child(div().absolute().left(px(10.5)).top(px(24.)).bottom(px(-8.)).w(px(1.)).bg(c.border)))
                    .child(row().absolute().left_0().top(px(1.)).justify_center().size(px(22.)).rounded_full().bg(c.muted).text_size(px(11.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child((n + 1).to_string()))
                    .child(div().text_size(px(13.5)).line_height(px(22.)).font_weight(FontWeight::MEDIUM).child(p.summary.clone()))
                    .map(|d| if p.output.is_some() { d.children(rows) } else { d.child(ui::shimmer(SharedString::from(format!("{}-p{n}", g.key)), "Preparing\u{2026}", c.muted_fg)) })
            }))
        } else if g.parts[0].output.is_some() {
            col().children(take(&read[0]))
        } else {
            col().py(px(4.)).text_size(px(12.)).child(ui::shimmer(id("working"), "Preparing changes\u{2026}", c.muted_fg))
        };
        let hidden = total.saturating_sub(SHOWN);
        let unfold = (hidden > 0).then(|| {
            let name = g.key.clone();
            Button::new(id("more")).look(Look::Ghost).dim(Dim::Xs).glyph(if whole { i!("chevron-up") } else { i!("chevron-down") }).label(if whole { "Show fewer".to_string() } else { format!("Show {hidden} more change{}", if hidden == 1 { "" } else { "s" }) }).tint(c.muted_fg).on_click(cx.listener(move |t, _, _, cx| {
                if !t.unfolded.remove(&name) {
                    t.unfolded.insert(name.clone());
                }
                cx.notify();
            }))
        });
        let checked = g.parts.last().and_then(|p| p.output.as_ref()).filter(|_| g.settled);
        let says = |k: &str| checked.map(|o| list(o, k).iter().filter_map(Value::as_str).map(str::to_string).collect::<Vec<_>>()).unwrap_or_default();
        let (errors, warnings) = (says("errors"), says("warnings"));
        let left = (!errors.is_empty() || !warnings.is_empty()).then(|| {
            let note = |why: &String, glyph, tone: Hsla| row().items_start().gap(px(6.)).text_color(tone).child(div().pt(px(1.5)).child(icon(glyph, 14., tone))).child(div().min_w_0().child(why.clone()));
            col()
                .gap(px(4.))
                .mx(px(12.))
                .mb(px(8.))
                .px(px(10.))
                .py(px(8.))
                .rounded(px(8.))
                .bg(c.muted.opacity(0.5))
                .text_size(px(12.))
                .line_height(px(17.))
                .child(div().font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(if errors.is_empty() { "Worth a look".to_string() } else { format!("{} after applying", ui::plural(errors.len(), "issue")) }))
                .children(errors.iter().map(|e| note(e, i!("circle-alert"), c.destructive)))
                .children(warnings.iter().map(|e| note(e, i!("triangle-alert"), c.warning)))
        });
        let busy = self.applying.as_deref() == Some(&g.key);
        let can = g.settled && self.applying.is_none() && !ops.is_empty();
        let small = |what: &str, words: String| button(id(what), words).dim(Dim::Xs).h(px(26.)).text_size(px(12.));
        let go = {
            let (name, ops) = (g.key.clone(), ops.clone());
            cx.listener(move |t: &mut Self, _: &ClickEvent, _: &mut Window, cx: &mut Context<Self>| t.apply(name.clone(), ops.clone(), cx))
        };
        let acts = match mark.as_str() {
            "applied" if stands => vec![hint(format!("On the canvas, not saved yet \u{b7} {} to undo", ui::chord("secondary-z")), ink).px(px(4.)).into_any_element()],
            "applied" => vec![small("again", "Apply again".into()).glyph(i!("rotate-ccw")).look(Look::Primary).tip("These changes are no longer on the canvas; apply them again").busy(busy).disabled(!can).on_click(go).into_any_element()],
            "discarded" => vec![small("again", "Reapply".into()).glyph(i!("rotate-ccw")).look(Look::Outline).tip("Apply this after all").busy(busy).disabled(!can).on_click(go).into_any_element()],
            _ => {
                let name = g.key.clone();
                let apply = small("apply", if several { format!("Apply all {}", g.parts.len()) } else { "Apply".into() }).glyph(i!("check")).look(Look::Primary).busy(busy).disabled(!can).on_click(go);
                vec![
                    if g.settled { apply } else { apply.tip("Waiting for the turn to finish proposing") }.into_any_element(),
                    small("discard", "Discard".into()).glyph(i!("x")).look(Look::Ghost).tint(c.muted_fg).disabled(!g.settled).on_click(cx.listener(move |t, _, _, cx| t.mark(&name, "discarded", cx))).into_any_element(),
                ]
            }
        };
        let touched = g.touched();
        let show = (!touched.is_empty()).then(|| {
            let to = self.builder.clone();
            small("show", "Show on canvas".into()).glyph(i!("scan-search")).look(Look::Ghost).tint(c.muted_fg).on_click(move |_, _, cx| to.update(cx, |b, cx| b.show_cards(touched.clone(), cx)))
        });
        let line_tone = if stands { c.success.opacity(0.35) } else if mark == "applied" { c.warning.opacity(0.35) } else { c.border };
        let title = if several { format!("{} proposals", g.parts.len()) } else { g.parts[0].summary.clone() };
        let about = if !g.settled { hint(if several { format!("{} proposals so far", g.parts.len()) } else { "Working out the changes".into() }, ink).into_any_element() } else { row().flex_wrap().gap_x(px(8.)).child(tally).when(several, |d| d.child(hint("applied together, in order", ink))).into_any_element() };
        col()
            .w_full()
            .gap(px(6.))
            .child(
                col()
                    .w_full()
                    .min_w_0()
                    .rounded(px(12.))
                    .border_1()
                    .border_color(line_tone)
                    .bg(c.card)
                    .overflow_hidden()
                    .when(mark == "discarded", |d| d.opacity(0.7))
                    .child(
                        row()
                            .items_start()
                            .gap(px(10.))
                            .px(px(12.))
                            .pt(px(12.))
                            .pb(px(8.))
                            .child(row().justify_center().flex_shrink_0().size(px(28.)).rounded(px(8.)).bg(c.primary.opacity(0.1)).child(icon(i!("sparkles"), 14., c.primary)))
                            .child(col().flex_1().min_w_0().gap(px(2.)).child(div().text_size(px(13.5)).line_height(px(19.)).font_weight(FontWeight::MEDIUM).child(title)).child(about))
                            .child(stand),
                    )
                    .child(col().px(px(12.)).pb(px(8.)).child(body).children(unfold.map(|b| row().mt(px(4.)).child(b))))
                    .children(left)
                    .children(self.refused.get(&g.key).map(|why| div().mx(px(12.)).mb(px(8.)).child(trouble(why.clone(), ink))))
                    .child(row().flex_wrap().gap(px(6.)).px(px(8.)).py(px(6.)).border_t_1().border_color(c.border).bg(c.muted.opacity(0.3)).children(acts).child(div().flex_1()).children(show)),
            )
            .children(refused)
            .into_any_element()
    }

    // ---- what was said ----

    fn message(&mut self, n: usize, groups: &[(String, Group)], ink: &Ink, window: &mut Window, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let m = self.chat.messages[n].clone();
        let live = self.running && n + 1 == self.chat.messages.len();
        // The turn's proposals are one card, under the last of them.
        let mut cards: HashMap<usize, AnyElement> = HashMap::new();
        for (k, p) in list(&m, "parts").iter().enumerate().filter(|(_, p)| tool_of(p) == Some(PROPOSAL)) {
            if let Some((_, g)) = groups.iter().find(|g| g.0 == text(p, "toolCallId")) {
                cards.insert(k, self.proposal(g, ink, cx));
            }
        }
        let this = cx.entity();
        let say: Say = Rc::new(move |words, window, cx| this.update(cx, |t, cx| t.fill(words, window, cx)));
        said::message(&m, live, ink, &say, |k, p| (tool_of(p) == Some(PROPOSAL)).then(|| cards.remove(&k)), window, cx)
    }

    // ---- the conversations ----

    fn bar(&self, ink: &Ink, cx: &mut Context<Self>) -> Div {
        let c = ink.c;
        let fresh = self.chat.messages.is_empty();
        let all = pages::fetch(&self.list_path(cx), cx);
        let sessions: Vec<&Value> = all.iter().flat_map(|v| list(v, "sessions")).filter(|s| s["messageCount"].as_u64().unwrap_or(0) > 0).collect();
        let shown = sessions.iter().find(|s| Some(text(s, "id")) == self.session.as_deref());
        let title = if fresh { "New conversation" } else { shown.map(|s| text(s, "preview")).filter(|p| !p.is_empty()).unwrap_or("This conversation") }.to_string();
        let place: Rc<std::cell::Cell<Bounds<Pixels>>> = Default::default();
        let from = place.clone();
        let this = cx.entity();
        let face = row().w_full().gap(px(6.)).child(icon(i!("messages-square"), 16., c.muted_fg)).child(div().min_w_0().truncate().text_size(px(13.5)).font_weight(FontWeight::NORMAL).child(title)).when(!sessions.is_empty(), |d| d.child(div().flex_shrink_0().px(px(6.)).rounded(px(6.)).bg(c.muted).text_size(px(12.)).line_height(px(20.)).font_weight(FontWeight::NORMAL).text_color(c.muted_fg).child(sessions.len().to_string()))).child(icon(i!("chevron-down"), 14., c.muted_fg)).child(div().flex_1());
        row()
            .flex_shrink_0()
            .min_w_0()
            .h(px(40.))
            .px(px(8.))
            .gap(px(4.))
            .border_b_1()
            .border_color(c.border)
            .child(div().relative().flex_1().min_w_0().child(canvas(move |b, _, _| place.set(b), |_, _, _, _| {}).absolute().inset_0()).child(Button::new("conversations").look(Look::Ghost).content(face).w_full().h(px(30.)).px(px(8.)).on_click(move |_, window, cx| {
                let this = this.clone();
                let view = super::bits::drawn(move |_, cx| conversations(&this, cx), cx);
                float::hang(from.get(), From::TopLeft, 352., view, window, cx)
            })))
            .child(button("new-conversation", "New").glyph(i!("plus")).look(Look::Ghost).tint(c.muted_fg).tip("Start a new conversation").disabled(self.running || fresh).on_click(cx.listener(|t, _, _, cx| t.open(None, cx))))
    }

    fn delete(&mut self, id: String, cx: &mut Context<Self>) {
        let call = store(cx).update(cx, |s, cx| s.call("DELETE", &format!("/api/helper-sessions/{}", encode(&id)), None, cx));
        cx.spawn(async move |this, cx| {
            let result = call.await;
            let _ = this.update(cx, |t, cx| match result {
                Ok(_) => {
                    if t.session.as_deref() == Some(&id) {
                        t.open(None, cx);
                    }
                    let path = t.list_path(cx);
                    store(cx).update(cx, |s, cx| s.invalidate(&[&path], cx));
                }
                Err(e) => t.builder.update(cx, |b, cx| b.say(Tone::Error, "Couldn't delete the conversation", &e.to_string(), cx)),
            });
        })
        .detach();
    }

    fn composer(&self, ink: &Ink, window: &Window, cx: &mut Context<Self>) -> Div {
        let c = ink.c;
        let any = !self.input.read(cx).value().trim().is_empty();
        let on = self.input.focus_handle(cx).is_focused(window);
        row()
            .items_end()
            .w_full()
            .pl(px(8.))
            .pr(px(6.))
            .py(px(6.))
            .gap(px(4.))
            .rounded(px(16.))
            .border_1()
            .border_color(if on { ink.line_strong } else { c.border })
            .bg(c.composer)
            .shadow(ui::shadow_card(&c))
            .child(div().flex_1().min_w_0().child(Textarea::new(&self.input).appearance(false).bordered(false)))
            .child(if self.running { key("stop-copilot", i!("square"), "Stop").look(Look::Secondary).on_click(cx.listener(|t, _, _, cx| t.stop(cx))) } else { key("send-copilot", i!("arrow-up"), "Send").look(Look::Primary).disabled(!any).on_click(cx.listener(|t, _, window, cx| t.send(window, cx))) })
    }
}

/// The conversations there have been about this signal, to take one up again.
fn conversations(copilot: &Entity<Copilot>, cx: &mut App) -> AnyElement {
    let ink = Ink::new(&colors(cx));
    let c = ink.c;
    let (path, now, busy) = {
        let t = copilot.read(cx);
        (t.list_path(cx), t.session.clone(), t.running)
    };
    let note = |words: &'static str| div().px(px(8.)).py(px(10.)).child(hint(words, &ink).text_size(px(13.))).into_any_element();
    let body = match (pages::fetch(&path, cx), pages::failed(&path, cx)) {
        (_, Some(why)) => col().gap(px(8.)).p(px(8.)).child(trouble(why, &ink)).child(row().child(button("again", "Retry").look(Look::Outline).on_click(move |_, _, cx| store(cx).update(cx, |s, cx| s.invalidate(&[&path], cx))))).into_any_element(),
        (None, _) => coming::pairs("conversation-coming", 4, &c).px(px(8.)).py(px(10.)).into_any_element(),
        (Some(v), _) => {
            let all: Vec<&Value> = list(&v, "sessions").iter().filter(|s| s["messageCount"].as_u64().unwrap_or(0) > 0).collect();
            if all.is_empty() {
                note("No conversations yet. The first message you send starts one.")
            } else {
                press::rows("conversation-list", all.into_iter().enumerate().map(|(n, s)| {
                        let id = text(s, "id").to_string();
                        let on = now.as_deref() == Some(&id);
                        let said = Some(text(s, "preview")).filter(|p| !p.is_empty()).unwrap_or("Untitled conversation").to_string();
                        let group = SharedString::from(format!("conversation-{n}"));
                        let shut = busy && !on;
                        let (a, b, gone, name) = (copilot.clone(), copilot.clone(), id.clone(), said.clone());
                        let count = s["messageCount"].as_u64().unwrap_or(0) as usize;
                        let mut about = format!("{} \u{b7} {}", ui::plural(count, "message"), crate::ui::time::age(s["updatedAt"].as_i64().unwrap_or(0)));
                        if on {
                            about += " \u{b7} open";
                        }
                        // One that is open, while it is being written to, stays.
                        let stays = busy && on;
                        let away: Rc<dyn Fn(&mut Window, &mut App)> = Rc::new(move |window, cx| {
                            float::close(window, cx);
                            let (to, id) = (b.clone(), gone.clone());
                            let about = format!("\"{name}\" and its proposals go. Changes already applied to the signal stay.");
                            window.defer(cx, move |window, cx| dialogs::confirm("Delete this conversation?", &about, "Delete", true, move |_, cx| to.update(cx, |t, cx| t.delete(id.clone(), cx)), window, cx));
                        });
                        let (by_key, by_menu) = (away.clone(), away.clone());
                        press::row(id.clone(), row()
                            .id(("conversation", n))
                            .on_key_down(move |e, window, cx| {
                                if matches!(e.keystroke.key.as_str(), "delete" | "backspace") && !e.keystroke.modifiers.modified() && !stays {
                                    cx.stop_propagation();
                                    by_key(window, cx)
                                }
                            })
                            .context(move |menu, _, _| {
                                let away = by_menu.clone();
                                menu.width(208.).item(Item::new("Delete conversation").glyph(i!("trash")).keys("delete").danger().disabled(stays).on_click(move |_, window, cx| away(window, cx)))
                            })
                            .group(group.clone())
                            .items_start()
                            .gap(px(8.))
                            .px(px(8.))
                            .py(px(6.))
                            .rounded(px(8.))
                            .map(|d| if shut { d.opacity(0.5) } else { d.cursor_pointer().hover(move |s| s.bg(c.hover)) })
                            .child(col().flex_1().min_w_0().gap(px(2.)).child(div().line_clamp(2).text_size(px(13.5)).line_height(px(19.)).when(on, |d| d.font_weight(FontWeight::MEDIUM)).child(said)).child(row().gap(px(6.)).text_size(px(12.)).text_color(c.muted_fg).when(s["activeRunId"].is_string(), |d| d.child(div().size(px(6.)).rounded_full().bg(c.primary))).child(about)))
                            .child(div().when(!ui::narrow(), |d| d.opacity(0.).group_hover(group, |s| s.opacity(1.))).child(form::small(("conversation-away", n), i!("trash"), "Delete conversation").skip().disabled(stays).on_click(move |_, window, cx| {
                                cx.stop_propagation();
                                away(window, cx)
                            })))
                            .on_click(move |_, window, cx| {
                                if !shut && !on {
                                    float::close(window, cx);
                                    a.update(cx, |t, cx| t.open(Some(id.clone()), cx))
                                }
                            }))
                    }))
                    .tall(px(384.))
                    .into_any_element()
            }
        }
    };
    col().p(px(6.)).child(div().px(px(8.)).py(px(4.)).text_size(px(12.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child("This signal's conversations")).child(body).into_any_element()
}

impl Render for Copilot {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let ink = Ink::new(&colors(cx));
        let c = ink.c;
        if self.opening {
            return div().size_full().overflow_hidden().bg(c.background).p(px(16.)).child(coming::talk("said-coming", &c)).into_any_element();
        }
        let bar = self.bar(&ink, cx);
        let composer = self.composer(&ink, window, cx);
        if self.chat.messages.is_empty() && self.chat.error.is_none() {
            let name = text(self.builder.read(cx).signal(), "name").to_string();
            return col()
                .size_full()
                .bg(c.background)
                .child(bar)
                .child(
                    div().id("copilot-start").flex_1().min_h_0().overflow_y_scroll().child(
                        col()
                            .min_h_full()
                            .justify_center()
                            .gap(px(20.))
                            .p(px(16.))
                            .child(
                                col()
                                    .items_center()
                                    .gap(px(6.))
                                    .text_center()
                                    .child(div().text_size(px(16.)).line_height(px(22.)).font_weight(FontWeight::MEDIUM).child(format!("Build {name} with AI")))
                                    .child(div().max_w(px(320.)).text_size(px(13.5)).line_height(px(20.)).text_color(c.muted_fg).child("Describe what should happen. Changes come back as proposals you apply to the canvas, then save.")),
                            )
                            .child(composer)
                            .child(col().gap(px(2.)).children(STARTERS.iter().enumerate().map(|(n, s)| {
                                press::stop(row().id(("starter", n)), &c).role(Role::Button).min_h(px(34.)).px(px(10.)).gap(px(8.)).rounded(px(10.)).cursor_pointer().text_size(px(13.5)).text_color(c.muted_fg).hover(move |s| s.bg(c.hover).text_color(c.foreground)).child(icon(i!("corner-down-right"), 14., c.muted_fg)).child(div().min_w_0().child(*s)).on_click(cx.listener(move |t, _, window, cx| t.fill(s.to_string(), window, cx)))
                            }))),
                    ),
                )
                .into_any_element();
        }
        let groups = changes::groups(&self.chat.messages, self.running);
        let mut rows: Vec<AnyElement> = Vec::new();
        for n in 0..self.chat.messages.len() {
            rows.extend(self.message(n, &groups, &ink, window, cx));
        }
        if self.running {
            let s = (now_ms() - self.since) / 1000;
            rows.push(row().gap(px(8.)).text_size(px(13.)).text_color(c.muted_fg).child(ui::shimmer("copilot-working", "Working", c.muted_fg)).when(s > 0, |d| d.child(if s < 60 { format!("{s}s") } else { ui::elapsed(s * 1000) })).into_any_element());
        }
        if let Some(why) = self.chat.error.clone() {
            let again = self.chat.asked();
            rows.push(
                ui::notice(i!("circle-x"), c.destructive, "The assistant stopped", why, &c)
                    .children(again.map(|words| button("ask-again", "Retry").look(Look::Outline).on_click(cx.listener(move |t, _, _, cx| t.say(words.clone(), cx)))))
                    .child(form::small("forget-error", i!("x"), "Dismiss").on_click(cx.listener(|t, _, _, cx| {
                        t.chat.error = None;
                        cx.notify();
                    })))
                    .into_any_element(),
            );
        }
        let away = !self.pinned;
        col()
            .size_full()
            .bg(c.background)
            .child(bar)
            .child(
                div()
                    .relative()
                    .flex_1()
                    .min_h_0()
                    .child(
                        div()
                            .id("copilot")
                            .size_full()
                            .overflow_y_scroll()
                            .track_scroll(&self.scroll)
                            // Read once the turn of the wheel has been taken.
                            .on_scroll(cx.listener(|_, _, window, cx| {
                                let this = cx.weak_entity();
                                window.on_next_frame(move |_, cx| {
                                    let _ = this.update(cx, |t, cx| {
                                        let left = t.scroll.max_offset().y + t.scroll.offset().y;
                                        let at_end = left < px(40.);
                                        if at_end != t.pinned {
                                            t.pinned = at_end;
                                            cx.notify();
                                        }
                                    });
                                })
                            }))
                            .child(col().gap(px(12.)).p(px(16.)).children(rows)),
                    )
                    .when(away, |d| {
                        d.child(row().absolute().bottom(px(8.)).left_0().right_0().justify_center().child(key("copilot-end", i!("arrow-down"), "To the end").look(Look::Outline).bg(c.card).rounded_full().on_click(cx.listener(|t, _, _, cx| {
                            t.pinned = true;
                            t.scroll.scroll_to_bottom();
                            cx.notify();
                        }))))
                    }),
            )
            .child(div().flex_shrink_0().px(px(12.)).pb(px(12.)).child(composer))
            .into_any_element()
    }
}
