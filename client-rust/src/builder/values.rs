//! What a value is changed with: a box for text, a number, an expression or JSON, the switch between
//! a fixed value and an expression, and the list of values an expression can point at.

use super::{
    bits::hint,
    chooser::{self, Ask, Opt},
    code::{Boxed, Lang, code},
    completion::{self, Completer, Env},
    form::{self, Style},
    ink::Ink,
    model::number,
    state::Builder,
};
use crate::{
    i,
    theme::px,
    ui::{self, Button, Dim, Look, col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::{Value, json};
use std::{any::TypeId, collections::HashMap, rc::Rc};

/// Takes a value. Nothing is a value that is not set, which is not the same as null.
pub type Put = Rc<dyn Fn(Option<Value>, &mut Window, &mut App)>;

/// Where a value stands.
#[derive(Clone)]
pub struct Ctx {
    pub builder: Entity<Builder>,
    /// What an expression there can read.
    pub env: Rc<Env>,
    pub ink: Ink,
    /// The step being changed, which is not offered to itself.
    pub own: Option<String>,
    /// The room there is, for what stands side by side.
    pub wide: f32,
}

impl Ctx {
    pub fn within(&self, less: f32) -> Self {
        Self { wide: self.wide - less, ..self.clone() }
    }
    pub fn reading(&self, env: Rc<Env>) -> Self {
        Self { env, ..self.clone() }
    }
}

pub fn formula(v: Option<&Value>) -> bool {
    v.and_then(Value::as_str).is_some_and(|s| s.starts_with('='))
}

pub fn as_text(v: Option<&Value>) -> String {
    v.map(completion::to_text).unwrap_or_default()
}

/// What controls keep for themselves, for as long as a builder is open. The window forgets what it
/// did not just draw, and a panel behind another is not drawn.
#[derive(Default)]
struct Kept {
    held: HashMap<(GlobalElementId, TypeId), AnyEntity>,
    builders: usize,
}
impl Global for Kept {}

/// A builder opened. When the last one is gone, so is what was kept.
pub fn keep_for<T: 'static>(cx: &mut Context<T>) {
    cx.default_global::<Kept>().builders += 1;
    cx.on_release(|_, cx| {
        let kept = cx.default_global::<Kept>();
        kept.builders = kept.builders.saturating_sub(1);
        if kept.builders == 0 {
            kept.held.clear();
        }
    })
    .detach();
}

/// The window's own `use_keyed_state`, but for what comes back after another panel was in front.
pub fn kept<S: 'static>(key: impl Into<SharedString>, window: &mut Window, cx: &mut App, init: impl FnOnce(&mut Window, &mut Context<S>) -> S) -> Entity<S> {
    let view = window.current_view();
    window.with_global_id(ElementId::from(key.into()), |id, window| {
        let id = (id.clone(), TypeId::of::<S>());
        let held = cx.default_global::<Kept>().held.get(&id).cloned();
        if let Some(state) = held.and_then(|e| e.downcast::<S>().ok()) {
            return state;
        }
        let state = cx.new(|cx| init(window, cx));
        cx.observe(&state, move |_, cx| cx.notify(view)).detach();
        cx.default_global::<Kept>().held.insert(id, state.clone().into_any());
        state
    })
}

/// Something only a control keeps: whether it is to be an expression before it is one.
pub fn flag(key: &str, start: bool, window: &mut Window, cx: &mut App) -> Entity<bool> {
    kept(key.to_string(), window, cx, |_, _| start)
}

pub fn flip(state: &Entity<bool>, to: bool, cx: &mut App) {
    state.update(cx, |s, cx| {
        *s = to;
        cx.notify();
    });
}

/// What is wrong with a value, a line each.
pub fn warnings(items: &[String], ink: &Ink) -> Option<Div> {
    let tone = ink.c.destructive;
    (!items.is_empty()).then(|| {
        col().gap(px(2.)).children(items.iter().map(|w| {
            row().items_start().gap(px(6.)).text_size(px(11.)).line_height(px(15.)).text_color(tone).child(div().pt(px(1.5)).child(icon(i!("triangle-alert"), 12., tone))).child(div().min_w_0().child(w.clone()))
        }))
    })
}

/// A small square of a row of controls.
pub fn square(id: impl Into<ElementId>, glyph: ui::Glyph, tip: impl Into<SharedString>) -> Button {
    ui::key(id, glyph, tip).look(Look::Outline).dim(Dim::Xs).size(px(32.)).rounded(px(7.))
}

/// From a fixed value to an expression and back. The small form stands among others in a form.
pub fn mode(key: &str, expr: bool, small: bool, ink: &Ink, turn: impl Fn(&mut Window, &mut App) + 'static) -> Button {
    let tip = if expr { "Use a fixed value" } else { "Use an expression (computed from state, settings, earlier steps)" };
    let glyph = if expr { i!("sigma") } else { i!("type") };
    let id = SharedString::from(format!("{key}-mode"));
    let b = if small {
        square(id, glyph, tip)
    } else {
        Button::new(id).glyph(glyph).label(if expr { "expr" } else { "fixed" }).look(Look::Ghost).dim(Dim::Xs).h(px(20.)).px(px(6.)).text_size(px(10.)).tip(tip)
    };
    b.when(expr, |b| b.bg(ink.accent_soft).tint(ink.c.tint)).on_click(move |_, window, cx| turn(window, cx))
}

/// The list of everything an expression here can read.
pub fn link(key: &str, ctx: &Ctx, small: bool, pick: impl Fn(String, &mut Window, &mut App) + 'static) -> Div {
    let id = SharedString::from(format!("{key}-link"));
    let tip = "Link to a value: an earlier step's output, input, state or settings";
    let b = if small { ui::key(id, i!("link-2"), tip).dim(Dim::Xs).size(px(20.)) } else { square(id, i!("link-2"), tip) };
    let place: Rc<std::cell::Cell<Bounds<Pixels>>> = Default::default();
    let from = place.clone();
    let env = ctx.env.clone();
    let pick = Rc::new(pick);
    div().relative().flex_shrink_0().child(canvas(move |b, _, _| place.set(b), |_, _, _, _| {}).absolute().inset_0()).child(b.on_click(move |_, window, cx| {
        let all: Vec<Opt> = completion::references(&env).into_iter().map(|r| Opt { mono: true, ..Opt::new(r.path.clone(), r.path, r.detail).group(r.group) }).collect();
        let pick = pick.clone();
        let ask = Ask { all, chosen: String::new(), free: false, none: "Nothing to link to. Add steps before this one, or settings.".into(), coming: None, width: 340. };
        chooser::open(from.get(), ask, Rc::new(move |v, window, cx| if let Some(v) = v { pick(v, window, cx) }), window, cx)
    }))
}

struct Typed {
    text: String,
    last: String,
    wrong: Option<String>,
}

/// JSON as text. What cannot be read stays in the box and is not stored.
#[allow(clippy::too_many_arguments)]
pub fn json(key: &str, value: Option<&Value>, words: &str, rows: usize, complete: Option<Completer>, put: Put, ink: &Ink, window: &mut Window, cx: &mut App) -> Div {
    let now = as_text(value);
    let first = now.clone();
    let state = kept(format!("{key}-typed"), window, cx, |_, _| Typed { text: first.clone(), last: first, wrong: None });
    if state.read(cx).last != now {
        state.update(cx, |s, _| *s = Typed { text: now.clone(), last: now, wrong: None });
    }
    let (text, wrong) = {
        let s = state.read(cx);
        (s.text.clone(), s.wrong.clone())
    };
    let commit: form::Said = Rc::new({
        let state = state.clone();
        move |t, window, cx| {
            let typed = t.trim();
            let read = if typed.is_empty() {
                Ok(None)
            } else if typed.starts_with('=') {
                Ok(Some(json!(typed)))
            } else {
                serde_json::from_str::<Value>(&t).map(Some).map_err(|e| e.to_string())
            };
            state.update(cx, |s, cx| {
                s.text = t.clone();
                match &read {
                    Ok(v) => (s.wrong, s.last) = (None, as_text(v.as_ref())),
                    Err(e) => s.wrong = Some(e.clone()),
                }
                cx.notify();
            });
            if let Ok(v) = read {
                put(v, window, cx)
            }
        }
    });
    let typed = text.trim();
    let neat = (wrong.is_none() && !typed.is_empty() && !typed.starts_with('=')).then(|| serde_json::from_str::<Value>(typed).ok().and_then(|v| serde_json::to_string_pretty(&v).ok())).flatten();
    let mut boxed = Boxed::new(Lang::Json, words.to_string()).rows(rows.max(1), 22).numbered().bad(wrong.is_some());
    boxed.complete = complete;
    let bad = ink.c.destructive;
    col().w_full().min_w_0().gap(px(4.)).child(code(format!("{key}-json"), &text, boxed, commit.clone(), ink, window, cx)).child(
        row()
            .min_h(px(16.))
            .justify_between()
            .gap(px(8.))
            .child(match &wrong {
                Some(e) => div().min_w_0().text_size(px(11.)).text_color(bad).child(e.clone()),
                None => hint("JSON, or an expression starting with =", ink).text_size(px(11.)),
            })
            .when_some(neat, |d, neat| d.child(form::quiet(SharedString::from(format!("{key}-format")), "Format", ink, move |_, window, cx| commit(neat.clone(), window, cx)).text_size(px(11.)))),
    )
}

/// Plain JSON, where nothing is worked out. The last text that could be read stands until the next.
#[allow(clippy::too_many_arguments)]
pub fn data(key: &str, value: Option<&Value>, says: &str, rows: usize, put: Put, ink: &Ink, window: &mut Window, cx: &mut App) -> Div {
    // A text of its own is said as JSON says one, in its quotes.
    let write = |v: Option<&Value>| v.map(|v| serde_json::to_string_pretty(v).unwrap_or_default()).unwrap_or_default();
    let now = write(value);
    let first = now.clone();
    let state = kept(format!("{key}-typed"), window, cx, |_, _| Typed { text: first.clone(), last: first, wrong: None });
    if state.read(cx).last != now {
        state.update(cx, |s, _| *s = Typed { text: now.clone(), last: now, wrong: None });
    }
    let (text, bad) = {
        let s = state.read(cx);
        (s.text.clone(), s.wrong.is_some())
    };
    let said: form::Said = Rc::new(move |t, window, cx| {
        let read = if t.trim().is_empty() { Ok(None) } else { serde_json::from_str::<Value>(&t).map(Some) };
        state.update(cx, |s, cx| {
            match &read {
                Ok(v) => (s.wrong, s.last) = (None, write(v.as_ref())),
                Err(e) => s.wrong = Some(e.to_string()),
            }
            s.text = t;
            cx.notify();
        });
        if let Ok(v) = read {
            put(v, window, cx)
        }
    });
    let boxed = Boxed::new(Lang::Json, says.to_string()).rows(rows.max(1), 14).bad(bad);
    col()
        .w_full()
        .min_w_0()
        .gap(px(4.))
        .child(code(format!("{key}-data"), &text, boxed, said, ink, window, cx))
        .when(bad, |d| d.child(div().text_size(px(11.)).text_color(ink.c.destructive).child("Not valid JSON yet: the last valid value is used.")))
}

/// An expression. It is kept with a `=` before it, unless it is `bare`: where nothing else can stand.
#[allow(clippy::too_many_arguments)]
pub fn expression(key: &str, value: Option<&Value>, words: &str, bare: bool, ctx: &Ctx, put: Put, window: &mut Window, cx: &mut App) -> AnyElement {
    let text = as_text(value);
    let text = text.strip_prefix('=').map(str::to_string).unwrap_or(text);
    let first = text.clone();
    let state = kept(format!("{key}-typed"), window, cx, |_, _| Typed { text: completion::laid_out(&first), last: first, wrong: None });
    if state.read(cx).last != text {
        state.update(cx, |s, _| *s = Typed { text: completion::laid_out(&text), last: text, wrong: None });
    }
    let shown = state.read(cx).text.clone();
    let said: form::Said = Rc::new(move |t, window, cx| {
        state.update(cx, |s, _| (s.text, s.last) = (t.clone(), t.clone()));
        put((!t.is_empty()).then(|| if bare { json!(t) } else { json!(format!("={t}")) }), window, cx)
    });
    let boxed = Boxed::new(Lang::Expr, words.to_string()).rows(1, 13).complete(completion::expression_completer(ctx.env.clone()));
    code(format!("{key}-expr"), &shown, boxed, said, &ctx.ink, window, cx)
}

/// Words, with `{{ }}` in them where they are worked out.
#[allow(clippy::too_many_arguments)]
pub fn words(key: &str, value: Option<&Value>, says: &str, long: Option<usize>, ctx: &Ctx, put: Put, window: &mut Window, cx: &mut App) -> AnyElement {
    let boxed = Boxed::new(Lang::Text, says.to_string()).complete(completion::template_completer(ctx.env.clone()));
    let boxed = match long {
        Some(rows) => boxed.rows(rows, 18),
        None => boxed.single(),
    };
    let said: form::Said = Rc::new(move |t, window, cx| put((!t.is_empty()).then(|| json!(t)), window, cx));
    code(format!("{key}-text"), &as_text(value), boxed, said, &ctx.ink, window, cx)
}

/// What a number typed so far is. Nothing while it is on its way to one.
pub fn number_of(t: &str) -> Option<Value> {
    let t = t.trim();
    if t.ends_with('.') || t.is_empty() {
        return None;
    }
    t.parse::<f64>().ok().filter(|n| n.is_finite()).map(number)
}

/// A number. "1." and "-" stay in the box until they are one.
pub fn figure(key: &str, value: Option<&Value>, says: &str, put: Put, ink: &Ink, window: &mut Window, cx: &mut App) -> AnyElement {
    let now = as_text(value);
    let first = now.clone();
    let state = kept(format!("{key}-typed"), window, cx, |_, _| Typed { text: first.clone(), last: first, wrong: None });
    if state.read(cx).last != now {
        state.update(cx, |s, _| *s = Typed { text: now.clone(), last: now, wrong: None });
    }
    let shown = state.read(cx).text.clone();
    let said: form::Said = Rc::new(move |t, window, cx| {
        let v = number_of(&t);
        let settled = v.is_some() || t.trim().is_empty();
        state.update(cx, |s, cx| {
            s.text = t;
            if settled {
                s.last = as_text(v.as_ref());
            }
            cx.notify();
        });
        if settled {
            put(v, window, cx)
        }
    });
    form::line(SharedString::from(format!("{key}-number")), &shown, Style::hint(says.to_string()), said, ink, window, cx)
}

/// A control for a value that may be worked out instead: a link to another value beside it, and the
/// switch to an expression. Text takes the link in the middle of itself.
#[allow(clippy::too_many_arguments)]
pub fn leaf(key: &str, value: Option<&Value>, ctx: &Ctx, fixed: bool, template: bool, put: Put, window: &mut Window, cx: &mut App, control: impl FnOnce(&mut Window, &mut App) -> AnyElement) -> Div {
    let want = flag(&format!("{key}-want"), false, window, cx);
    let expr = !fixed && !template && (formula(value) || *want.read(cx));
    let inside = if expr { expression(key, value, "nodes.step.field", false, ctx, put.clone(), window, cx) } else { control(window, cx) };
    let had = value.and_then(Value::as_str).unwrap_or_default().to_string();
    let wrong = if fixed { Vec::new() } else { value.map(|v| completion::lint(&ctx.env, v)).unwrap_or_default() };
    col()
        .w_full()
        .min_w_0()
        .gap(px(4.))
        .child(
            row()
                .items_start()
                .min_w_0()
                .gap(px(4.))
                .child(div().flex_1().min_w_0().child(inside))
                .when(!fixed, |d| {
                    let (pick, want_) = (put.clone(), want.clone());
                    let d = d.child(link(key, ctx, false, move |path, window, cx| {
                        if template {
                            pick(Some(json!(format!("{had}{{{{ {path} }}}}"))), window, cx)
                        } else {
                            flip(&want_, true, cx);
                            pick(Some(json!(format!("={path}"))), window, cx)
                        }
                    }));
                    if template {
                        return d;
                    }
                    d.child(mode(key, expr, true, &ctx.ink, move |window, cx| {
                        flip(&want, !expr, cx);
                        put(None, window, cx)
                    }))
                }),
        )
        .children(warnings(&wrong, &ctx.ink))
}

/// A value of several parts, which may be one expression as a whole.
#[allow(clippy::too_many_arguments)]
pub fn whole(key: &str, value: Option<&Value>, ctx: &Ctx, fixed: bool, head: Option<AnyElement>, put: Put, window: &mut Window, cx: &mut App, parts: impl FnOnce(&mut Window, &mut App) -> AnyElement) -> AnyElement {
    if fixed && head.is_none() {
        return parts(window, cx);
    }
    let want = flag(&format!("{key}-want"), false, window, cx);
    let expr = !fixed && (formula(value) || *want.read(cx));
    let body = if expr {
        let wrong = value.map(|v| completion::lint(&ctx.env, v)).unwrap_or_default();
        col().gap(px(6.)).child(expression(key, value, "settings.something", false, ctx, put.clone(), window, cx)).children(warnings(&wrong, &ctx.ink)).into_any_element()
    } else {
        parts(window, cx)
    };
    let head = if expr { Some(hint("Computed by an expression", &ctx.ink).text_size(px(11.)).into_any_element()) } else { head };
    col()
        .w_full()
        .min_w_0()
        .gap(px(6.))
        .child(row().min_w_0().gap(px(4.)).child(div().flex_1().min_w_0().children(head)).when(!fixed, |d| {
            let (pick, want_) = (put.clone(), want.clone());
            d.child(link(key, ctx, false, move |path, window, cx| {
                flip(&want_, true, cx);
                pick(Some(json!(format!("={path}"))), window, cx)
            }))
            .child(mode(key, expr, true, &ctx.ink, move |window, cx| {
                flip(&want, !expr, cx);
                put(None, window, cx)
            }))
        }))
        .child(body)
        .into_any_element()
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_number_is_one_when_it_is_finished() {
        assert_eq!(["1", " 2.5 ", "-3", "1.", "-", "", "x"].map(number_of), [Some(json!(1)), Some(json!(2.5)), Some(json!(-3)), None, None, None, None]);
        assert!(formula(Some(&json!("=a"))) && !formula(Some(&json!("a"))) && !formula(None));
    }
}
