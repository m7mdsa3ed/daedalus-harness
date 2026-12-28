//! One setting of a step, drawn as its kind asks: what it is for, examples to start from, its
//! control, and what is wrong with it.

use super::{
    bits::hint,
    cadence::{cadence, policy},
    chooser::{self, Face},
    code::{Boxed, Lang, code},
    completion::{self, Env, json_completer, lint, payload_schema, schema_problems},
    form::{self, quiet},
    grid::{self, grid},
    ink::Ink,
    model::{self, list, put as set, text},
    pair::pair,
    schema::{Both, Edit, both, bulb, chip, clipped, plain, tool_words},
    sources::{self, tool},
    state::Builder,
    values::{Ctx, Put, as_text, expression, figure, flag, flip, formula, link, mode, warnings, words},
};
use crate::{
    theme::{MONO, px},
    ui::{Switch, col, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::{Value, json};
use std::rc::Rc;

/// Where a step stands: on the canvas, in a handler, or among what runs when a run fails.
#[derive(Clone, PartialEq, Debug)]
pub enum Place {
    Canvas(String),
    Handler(usize, usize),
    Failure(usize),
}

impl Place {
    pub fn read<'a>(&self, def: &'a Value) -> Option<&'a Value> {
        match self {
            Place::Canvas(id) => model::node(def, id),
            Place::Handler(h, s) => list(list(def, "on").get(*h)?, "steps").get(*s),
            Place::Failure(s) => list(def, "onFailure").get(*s),
        }
    }
    fn write(&self, def: &mut Value, step: Value) {
        match self {
            Place::Canvas(id) => model::replace(def, "nodes", id, step),
            Place::Handler(h, s) => {
                if let Some(at) = def["on"].get_mut(*h).and_then(|h| h["steps"].get_mut(*s)) {
                    *at = step;
                }
            }
            Place::Failure(s) => {
                if let Some(at) = def["onFailure"].get_mut(*s) {
                    *at = step;
                }
            }
        }
    }
    /// The steps whose results one here can read.
    fn seen(&self, def: &Value) -> Vec<Value> {
        let more = match self {
            Place::Canvas(_) => &[],
            Place::Handler(h, _) => list(def, "on").get(*h).map_or(&[][..], |h| list(h, "steps")),
            Place::Failure(_) => list(def, "onFailure"),
        };
        model::nodes(def).iter().chain(more).cloned().collect()
    }
}

/// A step to change, wherever it stands.
#[derive(Clone)]
pub struct Step {
    pub builder: Entity<Builder>,
    pub place: Place,
}

impl Step {
    pub fn read(&self, cx: &App) -> Value {
        self.place.read(self.builder.read(cx).def()).cloned().unwrap_or_default()
    }
    /// Change the step as it is now.
    pub fn edit(&self, change: impl FnOnce(&mut Value), cx: &mut App) {
        self.builder.update(cx, |b, cx| {
            let mut def = (**b.def()).clone();
            let Some(mut step) = self.place.read(&def).cloned() else { return };
            change(&mut step);
            self.place.write(&mut def, step);
            b.edit(def, cx)
        })
    }
    pub fn fields(&self, cx: &App) -> Vec<Value> {
        self.builder.read(cx).types.of(&self.read(cx)).map(|i| list(i, "fields").to_vec()).unwrap_or_default()
    }
    /// Set some of its settings, and drop those that do not go with them any more.
    pub fn configure(&self, changes: Vec<(String, Option<Value>)>, cx: &mut App) {
        let fields = self.fields(cx);
        self.edit(
            |step| {
                let mut config = if step["config"].is_object() { step["config"].take() } else { json!({}) };
                for (k, v) in changes {
                    set(&mut config, &k, v);
                }
                step["config"] = completion::without_stale(&fields, &config).unwrap_or(config);
            },
            cx,
        )
    }
    /// What an expression in one of its settings can read.
    pub fn env(&self, key: &str, cx: &mut App) -> Rc<Env> {
        self.builder.update(cx, |b, cx| {
            let place = self.place.clone();
            b.env(format!("{place:?}.{key}"), |base| base.field(place.read(&base.def).unwrap_or(&Value::Null), &place.seen(&base.def), key), cx)
        })
    }
}

/// What a field is for, an example or two, and where its value comes from.
fn guide(key: &str, f: &Value, put: &Put, ink: &Ink, window: &mut Window, cx: &mut App) -> Option<Div> {
    let mut examples: Vec<&Value> = Vec::new();
    for v in f.get("example").into_iter().chain(list(f, "examples")) {
        if !examples.contains(&v) {
            examples.push(v);
        }
    }
    let (why, how, tip) = (text(f, "why"), text(f, "how"), text(f, "hint"));
    if [why, how, tip].iter().all(|s| s.is_empty()) && examples.is_empty() {
        return None;
    }
    let more = flag(&format!("{key}-more"), false, window, cx);
    let long = how.chars().count() > 70 && !*more.read(cx);
    let small = |s: String| hint(s, ink).text_size(px(11.5)).line_height(px(16.));
    Some(
        col()
            .gap(px(4.))
            .when(!why.is_empty(), |d| d.child(small(why.into()).text_color(ink.soft)))
            .when(!tip.is_empty(), |d| d.child(bulb(tip.to_string(), ink)))
            .when(!examples.is_empty(), |d| {
                d.child(row().min_w_0().flex_wrap().gap(px(4.)).child(small("e.g.".into()).text_size(px(10.5))).children(examples.into_iter().take(4).enumerate().map(|(n, ex)| {
                    let (put, ex) = (put.clone(), ex.clone());
                    let said = clipped(&plain(&ex), 64);
                    chip(SharedString::from(format!("{key}-eg{n}")), said, ink, Some(move |window: &mut Window, cx: &mut App| put(Some(ex.clone()), window, cx)))
                })))
            })
            .when(!how.is_empty(), |d| {
                if !long {
                    return d.child(small(format!("From: {how}")));
                }
                d.child(row().min_w_0().gap(px(4.)).child(small(format!("From: {how}")).min_w_0().truncate()).child(quiet(SharedString::from(format!("{key}-all")), "More", ink, move |_, _, cx| flip(&more, true, cx)).text_size(px(11.5)).text_color(ink.c.tint)))
            }),
    )
}

/// How a step's field is asked for, for those that borrow one.
pub fn field(f: &Value, step: &Step, wide: f32, window: &mut Window, cx: &mut App) -> AnyElement {
    let node = step.read(cx);
    let (name, id) = (text(f, "key").to_string(), text(&node, "id").to_string());
    let key = format!("f-{id}-{name}");
    let ink = Ink::new(&crate::theme::colors(cx));
    match text(f, "editor") {
        "agentPair" => {
            let (reads, writes) = (step.clone(), step.clone());
            let line = pair(&key, &step.builder, move |cx| reads.read(cx)["config"].clone(), Rc::new(move |changes, _, cx| writes.configure(changes.into_iter().map(|(k, v)| (k.to_string(), v)).collect(), cx)), &ink, cx);
            return form::labelled("Agent", line).into_any_element();
        }
        "decisionTable" => {
            let env = step.env("inputs", cx);
            let (reads, writes) = (step.clone(), step.clone());
            return grid(
                &key,
                &step.builder,
                &node["config"],
                Rc::new(move |cx| reads.read(cx)["config"].clone()),
                env,
                Rc::new(move |inputs, rules, _, cx| writes.configure(inputs.map(|v| ("inputs".to_string(), Some(v.into()))).into_iter().chain(rules.map(|v| ("rules".to_string(), Some(v.into())))).collect(), cx)),
                &ink,
                window,
                cx,
            );
        }
        _ => {}
    }
    let env = step.env(&name, cx);
    let put: Put = {
        let (step, name) = (step.clone(), name.clone());
        Rc::new(move |v, _, cx| step.configure(vec![(name.clone(), v)], cx))
    };
    plain_field(f, &key, &node, node["config"].get(&name), env, put, &step.builder, wide, window, cx)
}

/// Whether a yes/no field is on: what the step does by itself while nothing is set.
pub fn switched(f: &Value, v: Option<&Value>) -> bool {
    v.or(f.get("default")) == Some(&json!(true))
}

/// A field over any value. The list of what a step keeps in the state is one of these.
#[allow(clippy::too_many_arguments)]
pub fn plain_field(f: &Value, key: &str, node: &Value, v: Option<&Value>, env: Rc<Env>, put: Put, builder: &Entity<Builder>, wide: f32, window: &mut Window, cx: &mut App) -> AnyElement {
    let ink = Ink::new(&crate::theme::colors(cx));
    let ctx = Ctx { builder: builder.clone(), env, ink, own: node["id"].as_str().map(str::to_string), wide };
    let (kind, editor, source) = (text(f, "kind"), text(f, "editor"), text(f, "source"));
    let picks = !source.is_empty() || kind == "select";
    let scalar = picks || matches!(kind, "text" | "number");
    let expr = flag(&format!("{key}-expr-on"), formula(v), window, cx);
    let as_expr = *expr.read(cx) || formula(v) && picks;
    let example = f.get("example");
    let says = example.map(completion::to_text).unwrap_or_else(|| text(f, "placeholder").to_string());
    let worded = example.and_then(Value::as_str).unwrap_or(text(f, "placeholder")).to_string();
    let mut wrong: Vec<String> = Vec::new();
    let mut checked = false;
    let control = if matches!(editor, "cadence" | "schedulePolicy") {
        checked = true;
        let form = if editor == "cadence" { cadence(key, v, put.clone(), &ctx, window, cx) } else { policy(key, v, put.clone(), &ctx, window, cx) };
        let of = v.and_then(Value::as_str).unwrap_or("inline value").to_string();
        let says = Some(text(f, "placeholder")).filter(|p| !p.is_empty()).unwrap_or("settings.value").to_string();
        let inner = put.clone();
        col()
            .gap(px(8.))
            .child(form)
            .child(form::folded(
                format!("{key}-source"),
                false,
                |_| row().gap(px(4.)).text_size(px(11.)).text_color(ink.c.muted_fg).child("Source:").child(div().font_family(MONO).child(of)).child("\u{b7} change").into_any_element(),
                |window, cx| div().pt(px(6.)).child(expression(key, v, &says, false, &ctx, inner, window, cx)).into_any_element(),
                window,
                cx,
            ))
            .into_any_element()
    } else if kind == "boolean" {
        let (put, by_default) = (put.clone(), switched(f, None));
        row().h(px(32.)).child(Switch::new(SharedString::from(format!("{key}-switch"))).checked(switched(f, v)).on_click(move |on, window, cx| put((*on != by_default).then(|| json!(on)), window, cx))).into_any_element()
    } else if scalar && as_expr || kind == "expression" {
        let says = example.and_then(Value::as_str).map(|e| e.trim_start_matches('=').to_string()).unwrap_or_else(|| Some(text(f, "placeholder")).filter(|p| !p.is_empty()).unwrap_or("state.value").to_string());
        expression(key, v, &says, false, &ctx, put.clone(), window, cx)
    } else if picks {
        let on = f["dependsOn"].as_str().and_then(|k| node["config"].get(k));
        let found = if source.is_empty() {
            sources::Found { all: list(f, "options").iter().map(|o| chooser::Opt::new(text(o, "value"), text(o, "label"), text(o, "description"))).collect(), ..Default::default() }
        } else {
            sources::options(source, on, &ctx, cx)
        };
        let hint = Some(text(f, "placeholder")).filter(|p| !p.is_empty()).unwrap_or(if f["required"] == true { "Required" } else { "Optional" }).to_string();
        let put = put.clone();
        chooser::field(format!("{key}-pick"), &as_text(v), found.all, Face { hint, none: found.none, coming: found.coming, ..Default::default() }, Rc::new(move |v, window, cx| put(v.map(Value::from), window, cx)), &ink, window, cx)
    } else {
        match kind {
            "number" => figure(key, v, &says, put.clone(), &ink, window, cx),
            "text" => words(key, v, &worded, None, &ctx, put.clone(), window, cx),
            "textarea" => words(key, v, &worded, Some(3), &ctx, put.clone(), window, cx),
            // What a script holds is the step's own, so nothing in it is a template.
            "code" => {
                checked = true;
                script(key, v, text(f, "placeholder"), put.clone(), &ink, window, cx)
            }
            _ => {
                checked = true;
                json_field(f, key, node, v, &says, &ctx, put.clone(), &mut wrong, window, cx)
            }
        }
    };
    if !checked && kind != "boolean" {
        wrong.extend(v.map(|v| lint(&ctx.env, v)).unwrap_or_default());
    }
    let worded = matches!(kind, "text" | "textarea");
    let tools = (scalar || worded || kind == "expression").then(|| {
        let (pick, on, had) = (put.clone(), expr.clone(), v.and_then(Value::as_str).unwrap_or_default().to_string());
        let clear = put.clone();
        row()
            .flex_shrink_0()
            .gap(px(4.))
            .child(link(key, &ctx, true, move |path, window, cx| {
                if worded {
                    return pick(Some(json!(format!("{had}{{{{ {path} }}}}"))), window, cx);
                }
                flip(&on, true, cx);
                pick(Some(json!(format!("={path}"))), window, cx)
            }))
            .when(scalar, |d| {
                d.child(mode(key, as_expr, false, &ink, move |window, cx| {
                    flip(&expr, !as_expr, cx);
                    clear(None, window, cx)
                }))
            })
    });
    let about = guide(key, f, &put, &ink, window, cx);
    col()
        .w_full()
        .min_w_0()
        .gap(px(6.))
        .child(
            col()
                .gap(px(3.))
                .child(row().gap(px(8.)).child(row().flex_1().min_w_0().gap(px(4.)).text_size(px(13.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(text(f, "label").to_string()).when(f["required"] == true, |d| d.child(div().text_color(ink.c.tint).child("*")))).children(tools))
                .children(about),
        )
        .child(control)
        .children(warnings(&wrong, &ink))
        .when(!text(f, "help").is_empty(), |d| d.child(hint(text(f, "help").to_string(), &ink)))
        .into_any_element()
}

/// Source the step runs itself. Its long lines are wrapped or not, as the reader likes.
fn script(key: &str, v: Option<&Value>, says: &str, put: Put, ink: &Ink, window: &mut Window, cx: &mut App) -> AnyElement {
    let wrap = flag(&format!("{key}-wrap"), false, window, cx);
    let on = *wrap.read(cx);
    let mut boxed = Boxed::new(Lang::Expr, says.to_string()).rows(8, 24);
    boxed.wrap = on;
    // The box is made anew for another way of wrapping.
    let el = code(format!("{key}-script-{on}"), &as_text(v), boxed, Rc::new(move |t, window, cx| put((!t.is_empty()).then(|| json!(t)), window, cx)), ink, window, cx);
    col().gap(px(4.)).child(el).child(row().justify_end().child(quiet(SharedString::from(format!("{key}-wrap")), if on { "Don't wrap lines" } else { "Wrap lines" }, ink, move |_, _, cx| flip(&wrap, !on, cx)).text_size(px(11.)))).into_any_element()
}

#[allow(clippy::too_many_arguments)]
fn json_field(f: &Value, key: &str, node: &Value, v: Option<&Value>, says: &str, ctx: &Ctx, put: Put, wrong: &mut Vec<String>, window: &mut Window, cx: &mut App) -> AnyElement {
    let config = &node["config"];
    let ink = &ctx.ink;
    let mut above: Vec<Div> = Vec::new();
    let mut from = String::new();
    let mut complete = None;
    let note = |s: String| hint(s, ink).text_size(px(11.));
    let own = f.get("schema").cloned().unwrap_or_default();
    let schema = match text(f, "editor") {
        "toolArgs" => {
            let t = tool(config.get("server"), config.get("tool"), &ctx.env.settings, cx);
            let (words, schema) = tool_words(&t, ink);
            above = words;
            if schema.is_some() {
                from = format!("From {} input schema", t.name);
            }
            schema.unwrap_or_default()
        }
        "subflowInput" => {
            let null = Value::Null;
            match completion::resolve(config.get("signal").unwrap_or(&null), &ctx.env.settings) {
                Err(why) => {
                    above.push(note(format!("Target workflow not resolved ({why}).")));
                    Value::Null
                }
                Ok(slug) => match sources::signal_input(&slug, &ctx.builder, cx) {
                    Err(()) => {
                        above.push(note(format!("Could not load \"{slug}\".")));
                        Value::Null
                    }
                    Ok(None) => Value::Null,
                    Ok(Some(keys)) if keys.is_empty() => {
                        above.push(note(format!("\"{slug}\" reads no input.* keys.")));
                        Value::Null
                    }
                    Ok(Some(keys)) => {
                        from = format!("{slug} input reads");
                        json!({"type": "object", "additionalProperties": true, "properties": keys.into_iter().map(|k| (k.clone(), json!({"description": format!("read as input.{k} in {slug}")}))).collect::<model::Obj>()})
                    }
                },
            }
        }
        "eventPayload" => match payload_schema(node, &ctx.env.nodes) {
            Some(s) => {
                from = "Keys its waits read".into();
                s
            }
            None => own,
        },
        "jsonSchema" => {
            wrong.extend(v.map(schema_problems).unwrap_or_default());
            json!({"x-kind": "schema"})
        }
        "stateOps" => {
            complete = Some(json_completer(ctx.env.clone(), own.clone()));
            own
        }
        _ => own,
    };
    let edit = Edit { says: says.to_string(), around: Some(config), ..Edit::new(key, &schema, v, put, ctx) };
    let body = both(Both { edit, from, complete, rows: 4 }, window, cx);
    col().w_full().min_w_0().gap(px(6.)).children(above).child(body).into_any_element()
}

/// The fields of a step that are drawn: those that apply, and none that another one draws.
pub fn drawn_fields(all: &[Value], config: &Value) -> Vec<Value> {
    grid::without_table(super::pair::without_pair(all)).into_iter().filter(|f| completion::applies(f, config)).collect()
}

/// A step from elsewhere may hold what its fields would not show. That is dropped once.
pub fn drop_stale(step: &Step, window: &mut Window, cx: &mut App) {
    let stale = completion::without_stale(&step.fields(cx), &step.read(cx)["config"]).is_some();
    if stale {
        let step = step.clone();
        window.defer(cx, move |_, cx| step.configure(Vec::new(), cx));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_step_is_found_and_written_where_it_stands() {
        let mut def = json!({"nodes": [{"id": "a"}], "on": [{"id": "h", "steps": [{"id": "s"}, {"id": "t"}]}], "onFailure": [{"id": "f"}]});
        for (place, id) in [(Place::Canvas("a".into()), "a"), (Place::Handler(0, 1), "t"), (Place::Failure(0), "f")] {
            assert_eq!(place.read(&def).unwrap()["id"], id);
            place.write(&mut def, json!({"id": id, "name": "N"}));
            assert_eq!(place.read(&def).unwrap()["name"], "N");
        }
        assert_eq!(Place::Handler(0, 0).seen(&def).len(), 3, "the main flow and its own steps");
        assert!(Place::Handler(1, 0).read(&def).is_none());
        let fields = [json!({"key": "agentId"}), json!({"key": "who", "editor": "agentPair"}), json!({"key": "x", "when": {"key": "m", "in": ["1"]}})];
        let (on, plain) = (json!({"kind": "boolean", "default": true}), json!({"kind": "boolean"}));
        assert_eq!([switched(&on, None), switched(&on, Some(&json!(false))), switched(&plain, None), switched(&plain, Some(&json!(true)))], [true, false, false, true]);
        assert_eq!(drawn_fields(&fields, &json!({})).iter().map(|f| text(f, "key")).collect::<Vec<_>>(), ["who"]);
    }
}
