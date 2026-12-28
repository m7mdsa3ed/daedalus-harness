//! A decision table as the grid it is: a column for each input, a row for each rule, where the row
//! leads and what it gives. The first row whose cells all match wins.

use super::{
    bits::{hint, spoken},
    completion::Env,
    form::{self, Style},
    ink::Ink,
    model::{put as set, text},
    schema::adder,
    state::Builder,
    table::{cell_tag, format_cell, format_output, input_problem, moved, new_input_id, parse_cell, parse_output, port_problem, read, remove_input, rename_input, row_ports, set_cell},
    values::expression,
};
use crate::{
    chips::press,
    float::{self, From, Item, Menu},
    i,
    theme::{MONO, colors, px},
    ui::{self, Dim, Look, button, col, icon, row},
};
use gpui_kit::{component::input, prelude::FluentBuilder as _, *};
use serde_json::{Value, json};
use std::{cell::Cell, rc::Rc};

/// The grid holds the inputs and the rules both, so the rules are not listed again.
pub fn without_table(fields: Vec<Value>) -> Vec<Value> {
    let has = fields.iter().any(|f| f["editor"] == "decisionTable");
    fields.into_iter().filter(|f| !has || f["editor"] == "decisionTable" || f["key"] != "rules").collect()
}

pub type Read = Rc<dyn Fn(&App) -> Value>;
/// Takes the inputs, the rules or both.
pub type Write = Rc<dyn Fn(Option<Vec<Value>>, Option<Vec<Value>>, &mut Window, &mut App)>;

/// A cell's text is what was typed while it is typed in: "a," is on its way to a list of two.
#[allow(clippy::too_many_arguments)]
fn cell(key: String, stored: String, same: impl Fn(&str) -> bool, says: &str, style: Style, said: impl Fn(&str, &mut Window, &mut App) + 'static, ink: &Ink, window: &mut Window, cx: &mut App) -> (String, AnyElement) {
    let typed = window.use_keyed_state(SharedString::from(format!("{key}-typed")), cx, |_, _| stored.clone());
    if !same(typed.read(cx)) {
        typed.update(cx, |t, _| *t = stored);
    }
    let now = typed.read(cx).clone();
    let el = form::line(
        key,
        &now,
        Style { hint: says.to_string().into(), small: true, ..style },
        Rc::new(move |t, window, cx| {
            typed.update(cx, |s, cx| {
                *s = t.clone();
                cx.notify();
            });
            said(&t, window, cx)
        }),
        ink,
        window,
        cx,
    );
    (now, el)
}

#[allow(clippy::too_many_arguments)]
pub fn grid(key: &str, builder: &Entity<Builder>, config: &Value, read_now: Read, env: Rc<Env>, write: Write, ink: &Ink, window: &mut Window, cx: &mut App) -> AnyElement {
    let c = ink.c;
    let (inputs, rules) = read(config);
    let wide = |n: usize| match n {
        0 => 24.,
        1 => 128.,
        n if n < 2 + inputs.len() => 112.,
        n if n == 3 + inputs.len() => 116.,
        n if n == 4 + inputs.len() => 80.,
        _ => 108.,
    };
    let at = |n: usize, el: AnyElement| div().flex_shrink_0().w(px(wide(n))).child(el);
    let head = |words: &str| div().px(px(4.)).text_size(px(11.5)).font_weight(FontWeight::SEMIBOLD).child(words.to_string()).into_any_element();
    let set_rule = |n: usize| {
        let (rules, write) = (rules.clone(), write.clone());
        move |rule: Value, window: &mut Window, cx: &mut App| {
            let mut next = rules.clone();
            next[n] = rule;
            write(None, Some(next), window, cx)
        }
    };
    let mut lines: Vec<AnyElement> = Vec::new();
    let mut top = row().gap(px(6.)).child(at(0, hint("#", ink).text_center().text_size(px(10.)).into_any_element())).child(at(1, head("Row")));
    for (n, i) in inputs.iter().enumerate() {
        top = top.child(at(2 + n, column(key, n, i, builder, &read_now, &env, &write, ink)));
    }
    let k = inputs.len();
    lines.push(top.child(at(2 + k, head("Goes to"))).child(at(3 + k, head("Output"))).into_any_element());
    let ports = row_ports(&rules);
    let count = rules.len();
    for (r, rule) in rules.iter().enumerate() {
        let id = |what: &str| format!("{key}-r{r}-{what}");
        let name = {
            let (rule, set_rule) = (rule.clone(), set_rule(r));
            form::line(id("name"), text(&rules[r], "label"), Style::hint(format!("Row {}", r + 1)).small(), Rc::new(move |t, window, cx| {
                let mut next = rule.clone();
                set(&mut next, "label", (!t.is_empty()).then(|| json!(t)));
                set_rule(next, window, cx)
            }), ink, window, cx)
        };
        let mut line = row().gap(px(6.)).child(at(0, hint((r + 1).to_string(), ink).text_center().text_size(px(10.5)).into_any_element())).child(at(1, name));
        for (n, i) in inputs.iter().enumerate() {
            let col_id = text(i, "id").to_string();
            let held = rule["when"].get(&col_id).cloned();
            let (rule, set_rule, col) = (rule.clone(), set_rule(r), col_id.clone());
            let same = held.clone();
            let mono = cell_tag(held.as_ref()) == "expr";
            let (now, el) = cell(id(&format!("c{n}")), format_cell(held.as_ref()), move |t| parse_cell(t) == same, "any", if mono { Style::default().mono() } else { Style::default() }, move |t, window, cx| set_rule(set_cell(&rule, &col, t), window, cx), ink, window, cx);
            let tag = cell_tag(parse_cell(&now).as_ref());
            line = line.child(at(2 + n, div().relative().child(el).when(!tag.is_empty(), |d| d.child(row().absolute().right(px(7.)).top_0().bottom_0().child(div().text_size(px(9.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(tag.to_uppercase())))).into_any_element()));
        }
        let goes = {
            let problem = port_problem(&rule["port"]);
            let (one, set_one) = (rule.clone(), set_rule(r));
            let boxed = form::line(id("port"), text(rule, "port"), Style::hint("port").small().mono().bad(problem.is_some()), Rc::new(move |t, window, cx| {
                let mut next = one.clone();
                next["port"] = json!(t);
                set_one(next, window, cx)
            }), ink, window, cx);
            let (ports, one, set_one) = (ports.clone(), rule.clone(), Rc::new(set_rule(r)));
            let now = text(rule, "port").to_string();
            div()
                .id(SharedString::from(id("port-box")))
                .relative()
                .when_some(problem, |d, why| d.tooltip(ui::tip_of(why)))
                .child(boxed)
                // The ports the other rows lead to already.
                .when(ports.len() > 1 || ports.first().is_some_and(|p| *p != now), |d| {
                    d.child(row().absolute().right(px(3.)).top_0().bottom_0().child(ui::key(SharedString::from(id("ports")), i!("chevron-down"), "Ports in use").dim(Dim::Xs).size(px(20.)).menu(move |menu: Menu, _, _| {
                        ports.iter().fold(menu.width(180.), |menu, p| {
                            let (one, set_one, port) = (one.clone(), set_one.clone(), p.clone());
                            menu.item(Item::new(p.clone()).mono().checked(*p == now).on_click(move |_, window, cx| {
                                let mut next = one.clone();
                                next["port"] = json!(port);
                                set_one(next, window, cx)
                            }))
                        })
                    })))
                })
        };
        let gives = {
            let held = rule.get("output").cloned();
            let (one, set_one, same) = (rule.clone(), set_rule(r), held.clone());
            let typed = window.use_keyed_state(SharedString::from(format!("{}-typed", id("output"))), cx, |_, _| format_output(held.as_ref())).read(cx).clone();
            let bad = parse_output(&typed).is_err();
            let (_, el) = cell(id("output"), format_output(held.as_ref()), move |t| parse_output(t).map_or(true, |v| v == same), "none", Style::default().mono().bad(bad), move |t, window, cx| {
                if let Ok(v) = parse_output(t) {
                    let mut next = one.clone();
                    set(&mut next, "output", v);
                    set_one(next, window, cx)
                }
            }, ink, window, cx);
            div().id(SharedString::from(id("output-box"))).tooltip(ui::tip_of(if bad { "Not JSON yet: the output is kept as it was until it is" } else { "Values the next steps read, e.g. {\"dueInMinutes\": 5}; expressions see inputs" })).child(el)
        };
        let step = |by: isize| {
            let (rules, write) = (rules.clone(), write.clone());
            move |_: &ClickEvent, window: &mut Window, cx: &mut App| write(None, Some(moved(&rules, r, by)), window, cx)
        };
        let away = {
            let (rules, write) = (rules.clone(), write.clone());
            move |_: &ClickEvent, window: &mut Window, cx: &mut App| {
                let mut next = rules.clone();
                next.remove(r);
                write(None, Some(next), window, cx)
            }
        };
        let small = |what: &str, glyph, tip: String| ui::key(SharedString::from(id(what)), glyph, tip).dim(Dim::Xs).size(px(24.));
        let tools = row()
            .justify_end()
            .child(small("up", i!("arrow-up"), format!("Move row {} up", r + 1)).disabled(r == 0).on_click(step(-1)))
            .child(small("down", i!("arrow-down"), format!("Move row {} down", r + 1)).disabled(r + 1 == count).on_click(step(1)))
            .child(small("away", i!("trash"), format!("Delete row {}", r + 1)).on_click(away));
        lines.push(line.child(at(2 + k, goes.into_any_element())).child(at(3 + k, gives.into_any_element())).child(at(4 + k, tools.into_any_element())).into_any_element());
    }
    let (a, b, c_, d_) = (inputs.clone(), write.clone(), rules.clone(), write.clone());
    let bare = inputs.is_empty() && rules.is_empty();
    col()
        .w_full()
        .min_w_0()
        .gap(px(8.))
        .when(bare, |d| d.child(hint("An empty table. Add an input (a column: something the rows compare) and a row (what to do when the cells match).", ink).line_height(px(18.))))
        .child(div().id(SharedString::from(format!("{key}-table"))).w_full().min_w_0().overflow_x_scroll().rounded(px(9.)).bg(c.well).child(col().gap(px(4.)).p(px(6.)).children(lines)))
        .child(
            row()
                .flex_wrap()
                .gap(px(6.))
                .child(adder(SharedString::from(format!("{key}-add-row")), "Add row", ink).on_click(move |_, window, cx| {
                    let mut next = c_.clone();
                    next.push(json!({"when": {}, "port": ""}));
                    d_(None, Some(next), window, cx)
                }))
                .child(adder(SharedString::from(format!("{key}-add-input")), "Add input", ink).on_click(move |_, window, cx| {
                    let mut next = a.clone();
                    next.push(json!({"id": new_input_id(&a), "value": ""}));
                    b(Some(next), None, window, cx)
                })),
        )
        .child(
            col().gap(px(2.)).text_size(px(11.)).line_height(px(15.5)).text_color(c.muted_fg).children(
                [
                    "Rows are tried top to bottom; **the first row whose cells all match wins**, and none matching leaves by `default`.",
                    "A cell: `empty` any value \u{b7} `pass` that value \u{b7} `a, b` any of \u{b7} `=value >= 15` an expression \u{b7} `\"5\"` the text 5, not the number.",
                ]
                .map(|line| spoken(line, ink)),
            ),
        )
        .into_any_element()
}

/// A column's name and what it is worked out from. It opens to be changed.
#[allow(clippy::too_many_arguments)]
fn column(key: &str, n: usize, i: &Value, builder: &Entity<Builder>, read_now: &Read, env: &Rc<Env>, write: &Write, ink: &Ink) -> AnyElement {
    let c = ink.c;
    let name = i["label"].as_str().filter(|l| !l.is_empty()).unwrap_or(text(i, "id")).to_string();
    let of = text(i, "value").trim_start_matches('=').to_string();
    let place: Rc<Cell<Bounds<Pixels>>> = Default::default();
    let from = place.clone();
    let open = (builder.clone(), read_now.clone(), env.clone(), write.clone());
    let (tone, says) = if of.is_empty() { (c.warning, "no value yet".to_string()) } else { (c.muted_fg, of) };
    press::stop(div().id(SharedString::from(format!("{key}-col{n}"))), &c)
        .role(Role::Button)
        .relative()
        .min_w_0()
        .px(px(4.))
        .py(px(2.))
        .rounded(px(5.))
        .cursor_pointer()
        .hover(move |s| s.bg(c.hover))
        .tooltip(ui::tip_of("Edit this input"))
        .child(canvas(move |b, _, _| place.set(b), |_, _, _, _| {}).absolute().inset_0())
        .child(row().min_w_0().gap(px(4.)).child(div().min_w_0().truncate().text_size(px(11.5)).font_weight(FontWeight::SEMIBOLD).child(name)).child(icon(i!("settings"), 11., c.muted_fg.opacity(0.6))))
        .child(div().truncate().font_family(MONO).text_size(px(10.)).text_color(tone).child(says))
        .on_click(move |_, window, cx| {
            let (builder, read_now, env, write) = open.clone();
            let view = cx.new(|cx| {
                cx.observe(&builder, |_, _, cx| cx.notify()).detach();
                Column { n, builder, read: read_now, env, write, id: None }
            });
            float::hang(from.get(), From::TopLeft, 300., view.into(), window, cx)
        })
        .into_any_element()
}

struct Column {
    n: usize,
    builder: Entity<Builder>,
    read: Read,
    env: Rc<Env>,
    write: Write,
    /// The id as it is typed, until it is one that can be used.
    id: Option<String>,
}

impl Render for Column {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let ink = Ink::new(&colors(cx));
        let c = ink.c;
        let (inputs, rules) = read(&(self.read)(cx));
        let n = self.n;
        let Some(i) = inputs.get(n).cloned() else { return col() };
        let id = self.id.clone().unwrap_or_else(|| text(&i, "id").to_string());
        let problem = input_problem(&inputs, n, &id);
        let (this, write, old) = (cx.entity(), self.write.clone(), text(&i, "id").to_string());
        let (all, rows) = (inputs.clone(), rules.clone());
        // The rows follow only a name that can be used. Until then the old one stands.
        let id_box = form::line("column-id", &id, Style::default().small().mono().bad(problem.is_some()), Rc::new(move |t, window, cx| {
            let ok = input_problem(&all, n, &t).is_none();
            this.update(cx, |s, cx| {
                s.id = (!ok).then(|| t.clone());
                cx.notify();
            });
            if ok && t != old {
                let (inputs, rules) = rename_input(&all, &rows, &old, &t);
                write(Some(inputs), Some(rules), window, cx)
            }
        }), &ink, window, cx);
        let edit = |k: &'static str| {
            let (all, write) = (inputs.clone(), self.write.clone());
            move |v: Option<Value>, window: &mut Window, cx: &mut App| {
                let mut next = all.clone();
                set(&mut next[n], k, v);
                write(Some(next), None, window, cx)
            }
        };
        let label = edit("label");
        let label_box = form::line("column-label", text(&i, "label"), Style::hint(text(&i, "id").to_string()).small(), Rc::new(move |t, window, cx| label((!t.is_empty()).then(|| json!(t)), window, cx)), &ink, window, cx);
        let ctx = super::values::Ctx { builder: self.builder.clone(), env: self.env.clone(), ink, own: None, wide: 276. };
        let value_box = expression("column-value", i.get("value"), "state.status", false, &ctx, Rc::new(edit("value")), window, cx);
        let (all, rows, write, gone) = (inputs.clone(), rules.clone(), self.write.clone(), text(&i, "id").to_string());
        let part = |name: &'static str, control: AnyElement, says: String, bad: bool| {
            col().gap(px(4.)).child(div().text_size(px(12.)).font_weight(FontWeight::MEDIUM).child(name)).child(control).when(!says.is_empty(), |d| d.child(hint(says, &ink).text_size(px(11.)).when(bad, |d| d.text_color(c.destructive))))
        };
        col()
            .capture_action(|_: &input::Enter, window, cx| {
                cx.stop_propagation();
                float::close(window, cx)
            })
            .gap(px(10.))
            .p(px(12.))
            .child(part("Id", id_box, problem.unwrap_or("What the rows call this column.").to_string(), problem.is_some()))
            .child(part("Heading", label_box, String::new(), false))
            .child(part("Value", value_box, "Worked out once per visit; every row compares its cell with it.".into(), false))
            .child(row().child(button("column-away", "Remove this input").glyph(i!("trash")).look(Look::Ghost).on_click(move |_, window, cx| {
                let (inputs, rules) = remove_input(&all, &rows, &gone);
                float::close(window, cx);
                write(Some(inputs), Some(rules), window, cx)
            })))
    }
}
