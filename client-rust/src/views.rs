//! Which body an opened call has. The reading is `tools`, the drawing is `panes`: this is the table
//! between them, as client/src/components/tool-views/index.tsx is.

use crate::theme::px;
use crate::{
    fold::{Item, vendor},
    panes, prefs,
    theme::{Colors, colors},
    tools::{self, ToolRef},
    transcript::{prose, todo_list},
    ui::col,
};
use gpui_kit::{prelude::FluentBuilder as _, *};

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum View {
    Edit,
    Todos,
    Shell,
    Read,
    Search,
    Script,
    Web,
    Plan,
    Plain,
}

impl View {
    /// It is a box of its own, so it fills the card instead of standing inside its padding.
    pub fn fills(self) -> bool {
        matches!(self, View::Edit | View::Shell | View::Read)
    }
}

/// The list a call keeps, when that is what it does.
pub fn todos(tool: &ToolRef) -> Option<&Vec<serde_json::Value>> {
    ["todos", "plan", "items"].iter().find_map(|k| tool.raw_input[*k].as_array()).filter(|l| l.iter().all(|e| e.is_object() && (e["content"].is_string() || e["text"].is_string() || e["step"].is_string())))
}

pub fn of(tool: &ToolRef) -> View {
    let name = tools::bare(tool);
    if tools::is_script(tool) {
        return View::Script;
    }
    if matches!(name.as_str(), "exitplanmode" | "exit_plan_mode") && tool.raw_input["plan"].is_string() {
        return View::Plan;
    }
    if todos(tool).is_some() {
        return View::Todos;
    }
    if tools::web(tool).is_some() {
        return View::Web;
    }
    if tools::mcp(tool).is_some() {
        return View::Plain;
    }
    if tool.terminal.is_some() || tool.raw_input["command"].is_string() {
        return View::Shell;
    }
    match tools::kind(tool) {
        "edit" => View::Edit,
        "read" => View::Read,
        "search" => View::Search,
        "execute" => View::Shell,
        _ if tools::has_diff(tool) => View::Edit,
        _ => View::Plain,
    }
}

pub fn has_detail(tool: &ToolRef, view: View) -> bool {
    match view {
        View::Edit => tools::has_diff(tool) || !tools::edits(tool).is_empty() || tool.failed(),
        View::Read => !tools::output(tool).trim().is_empty(),
        _ => !tool.raw_input.is_null() || !tool.content.is_empty() || !tool.locations.is_empty() || !tools::output(tool).is_empty(),
    }
}

/// Whether it is open without being asked: what it did is what it shows.
pub fn opens(tool: &ToolRef, view: View, edits: bool) -> bool {
    match view {
        View::Edit => edits,
        View::Plan => true,
        _ => matches!(tools::bare(tool).as_str(), "askuserquestion" | "ask_user_question"),
    }
}

/// A program, and what it gave back.
pub fn script(id: &str, code: &str, output: &str, failed: bool, c: &Colors, _: &mut Window, _: &mut App) -> AnyElement {
    let name = |part: &str| SharedString::from(format!("{id}-{part}"));
    let (answer, console) = output.rsplit_once("\n\nconsole:\n").map_or((output, None), |(a, b)| (a, Some(b)));
    let stopped = answer.starts_with("[script ") || answer.starts_with("[the script sandbox");
    let bad = failed || stopped || answer.starts_with("The script threw:");
    let source = div().w_full().rounded(px(9.)).bg(c.muted).overflow_hidden().child(crate::ui::scroller(name("source"), div().px(px(12.)).py(px(8.)).child(panes::highlighted(name("code"), code, "javascript", false))).tall(448.));
    let given = serde_json::from_str::<serde_json::Value>(answer).map_or_else(|_| answer.to_string(), |v| tools::pretty(&v));
    col()
        .w_full()
        .gap(px(8.))
        .child(panes::part("Script", c.muted_fg, source))
        .when(!answer.trim().is_empty(), |d| d.child(panes::part(if stopped { "Stopped" } else if bad { "Threw" } else { "Returned" }, if bad { c.destructive } else { c.muted_fg }, panes::code_pane(name("answer"), given, c))))
        .when_some(console, |d, lines| d.child(panes::part("Console", c.muted_fg, panes::code_pane(name("console"), lines.to_string(), c))))
        .into_any_element()
}

pub fn detail(item: &Item, view: View, window: &mut Window, cx: &mut App) -> AnyElement {
    let c = colors(cx);
    let Some(tool) = item.tool() else { return Empty.into_any_element() };
    let body = body(&item.id, tool, view, &c, window, cx);
    if !prefs::get(cx).show_raw {
        return body;
    }
    let raw = serde_json::json!({
        "toolCallId": item.id, "name": tool.name, "title": tool.title, "kind": tool.kind, "status": tool.status,
        "rawInput": tool.raw_input, "rawOutput": tool.raw_output, "content": tool.content, "locations": tool.locations, "_meta": tool.meta,
    });
    col().w_full().gap(px(8.)).child(body).child(panes::part("Raw call", c.muted_fg, panes::code_pane(SharedString::from(format!("{}-raw", item.id)), tools::pretty(&raw), &c))).into_any_element()
}

fn body(id: &str, tool: &ToolRef, view: View, c: &Colors, window: &mut Window, cx: &mut App) -> AnyElement {
    let name = |part: &str| SharedString::from(format!("{id}-{part}"));
    let output = tools::output(tool);
    let failed = |text: String| div().w_full().rounded(px(9.)).bg(c.destructive.opacity(0.1)).text_color(c.destructive).overflow_hidden().child(crate::ui::scroller(name("error"), div().px(px(12.)).py(px(8.)).font_family(crate::theme::MONO).text_size(px(12.)).line_height(px(20.)).child(text)).tall(448.).wraps(true));
    match view {
        View::Edit => {
            let edits = tools::edits(tool);
            col()
                .w_full()
                .when(!edits.is_empty(), |d| d.child(panes::diff(name("diff"), &edits, true, prefs::get(cx).split_diffs, c)))
                .when(tool.failed() && !output.trim().is_empty(), |d| d.child(div().p(px(10.)).child(failed(output))))
                .into_any_element()
        }
        View::Shell => {
            let command = tools::text_of(&tool.raw_input["command"]).unwrap_or_else(|| tool.title.clone());
            let exit = tools::exit_code(tool);
            panes::shell(id, &command, output, tool.failed() || exit.is_some_and(|code| code != 0), tool.active(), exit, window, cx)
        }
        _ if tool.failed() && !output.trim().is_empty() && !matches!(view, View::Script) => {
            let input = given(tool);
            col().w_full().gap(px(8.)).when_some(input.filter(|_| view == View::Plain), |d, input| d.child(panes::part("Input", c.muted_fg, panes::code_pane(name("in"), input, c)))).child(div().when(view.fills(), |d| d.p(px(10.))).child(failed(output))).into_any_element()
        }
        View::Read => {
            let path = tools::heading(tool).file.unwrap_or_default();
            let first = tool.raw_input["offset"].as_u64().unwrap_or(1).max(1) as usize;
            panes::read(id, output, first, tools::language(&path), window, cx)
        }
        View::Search => panes::matches(id, tool, &output, cx),
        View::Script => script(id, &tools::text_of(&tool.raw_input["code"]).unwrap_or_default(), &output, tool.failed(), c, window, cx),
        View::Todos => todo_list(todos(tool).map_or(&[], |l| l), c).into_any_element(),
        View::Plan => prose(name("plan"), tools::text_of(&tool.raw_input["plan"]).unwrap_or_default(), false, cx).into_any_element(),
        View::Web | View::Plain => {
            let input = given(tool).filter(|_| view == View::Plain);
            let markdown = view == View::Web || vendor(&tool.meta, "daedalus")["format"] == "markdown";
            let blank = input.is_none() && output.trim().is_empty();
            col()
                .w_full()
                .gap(px(8.))
                .when_some(input, |d, input| d.child(panes::part("Input", c.muted_fg, panes::code_pane(name("in"), input, c))))
                .when(!output.trim().is_empty(), |d| {
                    d.child(panes::part("Output", c.muted_fg, if markdown { prose(name("md"), output, false, cx).text_size(px(13.)).line_height(px(20.)).into_any_element() } else { panes::code_pane(name("out"), output, c).into_any_element() }))
                })
                .when(blank, |d| d.child(div().text_size(px(12.)).text_color(c.muted_fg).child(if tool.active() { "Running\u{2026}" } else { "It answered nothing." })))
                .into_any_element()
        }
    }
}

fn given(tool: &ToolRef) -> Option<String> {
    let input = tools::mcp(tool).map_or_else(|| tool.raw_input.clone(), |(_, _, args)| args);
    let empty = input.is_null() || input.as_object().is_some_and(|o| o.is_empty());
    (!empty).then(|| tools::pretty(&input))
}
