//! Which body an opened call has. The reading is `tools`, the drawing is `panes`: this is the table
//! between them, as client/src/components/tool-views/index.tsx is.

use crate::theme::px;
use crate::{
    fold::{Item, vendor},
    panes, prefs,
    theme::{Colors, colors},
    tools::{self, ToolRef},
    transcript::prose,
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
    WebSearch,
    WebFetch,
    /// A fetch of something that is not a page on the web.
    Fetch,
    Plan,
    /// What the reader was asked, and answered.
    Questions,
    /// The project's browser: a page, not a result.
    Browser,
    Harness,
    Mcp,
    ToolSearch,
    Findings,
    Skill,
    /// Work handed to another agent, and a word to one that has it.
    Launch,
    Message,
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
    if tools::asks(tool) {
        return View::Questions;
    }
    if tools::launch(tool).is_some() {
        return View::Launch;
    }
    if tools::message(tool).is_some() {
        return View::Message;
    }
    if tools::harness::harness(tool).is_some() {
        return View::Harness;
    }
    if tools::is_tool_search(tool) {
        return View::ToolSearch;
    }
    if tools::findings(tool).is_some() {
        return View::Findings;
    }
    if tools::skill(tool).is_some() {
        return View::Skill;
    }
    if tools::plan_call(tool).is_some() || todos(tool).is_some() {
        return View::Todos;
    }
    if tools::is_browser(tool) {
        return View::Browser;
    }
    if tools::is_search(tool) {
        return View::WebSearch;
    }
    if tools::web(tool).is_some() {
        return View::WebFetch;
    }
    if tools::mcp(tool).is_some() {
        return View::Mcp;
    }
    if tool.terminal.is_some() || tool.raw_input["command"].is_string() {
        return View::Shell;
    }
    match tools::kind(tool) {
        "edit" => View::Edit,
        "read" => View::Read,
        "search" => View::Search,
        "execute" => View::Shell,
        "fetch" => View::Fetch,
        _ if tools::has_diff(tool) => View::Edit,
        _ => View::Plain,
    }
}

pub fn has_detail(tool: &ToolRef, view: View) -> bool {
    match view {
        View::Edit => tools::has_diff(tool) || !tools::edits(tool).is_empty() || tool.failed(),
        View::Read => tools::answered(tool) || !tools::media(tool).is_empty(),
        _ => !tool.raw_input.is_null() || !tool.content.is_empty() || !tool.locations.is_empty() || tools::answered(tool),
    }
}

/// Whether it is open without being asked: what it did is what it shows.
pub fn opens(view: View, edits: bool) -> bool {
    match view {
        View::Edit => edits,
        View::Plan | View::Questions => true,
        _ => false,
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

/// What a call's body needs that is not in the call.
#[derive(Default)]
pub struct Around {
    pub thread: String,
    /// What a browser step was about, as the page read before it calls it.
    pub named: Option<String>,
    /// The checklist as it was before this call wrote it.
    pub before: Vec<serde_json::Value>,
    /// What an agent was asked is drawn already, over what it did.
    pub asked: bool,
}

impl Around {
    pub fn of(item: &Item, view: View, thread: &str, items: &[Item]) -> Self {
        let target = || tools::browser(item.tool()?)?.target();
        Self {
            thread: thread.into(),
            named: (view == View::Browser).then(target).flatten().and_then(|uid| tools::element(items, &item.id, &uid)),
            before: if view == View::Todos { crate::todos::before(items, &item.id) } else { Vec::new() },
            asked: false,
        }
    }
}

pub fn detail(item: &Item, view: View, around: &Around, window: &mut Window, cx: &mut App) -> AnyElement {
    let c = colors(cx);
    let Some(tool) = item.tool() else { return Empty.into_any_element() };
    let body = if view == View::Browser {
        panes::browser::draw(&item.id, tool, around.named.as_deref(), window, cx)
    } else {
        let parts = panes::media::draw(&item.id, tool, window, cx);
        if parts.is_empty() {
            body(&item.id, tool, view, around, &c, window, cx)
        } else {
            let wordless = !tools::answered(tool);
            let words = (view != View::Read || !wordless).then(|| body(&item.id, tool, view, around, &c, window, cx));
            col().w_full().gap(px(8.)).children(words).child(col().w_full().gap(px(8.)).when(view.fills(), |d| d.p(px(10.))).children(parts)).into_any_element()
        }
    };
    if !prefs::get(cx).show_raw {
        return body;
    }
    let raw = serde_json::json!({
        "toolCallId": item.id, "name": tool.name, "title": tool.title, "kind": tool.kind, "status": tool.status,
        "rawInput": tool.raw_input, "rawOutput": tool.raw_output, "content": tool.content, "locations": tool.locations, "_meta": tool.meta,
    });
    col().w_full().gap(px(8.)).child(body).child(panes::part("Raw call", c.muted_fg, panes::code_pane(SharedString::from(format!("{}-raw", item.id)), tools::pretty(&raw), &c))).into_any_element()
}

/// How many there are of [`sample`].
pub const SAMPLES: usize = 4;

/// A step of each common kind, open. It is drawn once where nobody sees it, so that the first one the
/// reader opens finds its code compiled and its letters made.
pub fn sample(n: usize, window: &mut Window, cx: &mut App) -> AnyElement {
    const LETTERS: &str = "the quick brown fox jumps over the lazy dog\nTHE QUICK BROWN FOX JUMPS OVER THE LAZY DOG\n0123456789 .,:;!?'\"`()[]{}<>/|\\@#$%^&*-_=+~\n";
    let (view, name, input) = [
        (View::Shell, "Bash", serde_json::json!({"command": format!("cd /tmp && FOO=bar ls -la \"$HOME\" | grep 'a' # {}", LETTERS.replace('\n', " "))})),
        (View::Edit, "Edit", serde_json::json!({"file_path": "a.rs", "old_string": "let a = 1;\nlet b = 2;\n", "new_string": format!("let a = 1;\n// {LETTERS}")})),
        (View::Read, "Read", serde_json::json!({"file_path": "a.rs"})),
        (View::Plain, "Tool", serde_json::json!({"text": LETTERS})),
    ][n.min(SAMPLES - 1)].clone();
    let tool = ToolRef { title: name.into(), name: Some(name.into()), status: "completed".into(), raw_output: LETTERS.into(), raw_input: input, ..Default::default() };
    let item = Item::new(format!("sample-{n}"), crate::fold::Kind::Tool(crate::fold::Held::new(tool)));
    detail(&item, view, &Around::default(), window, cx)
}

fn body(id: &str, tool: &ToolRef, view: View, around: &Around, c: &Colors, window: &mut Window, cx: &mut App) -> AnyElement {
    let name = |part: &str| SharedString::from(format!("{id}-{part}"));
    let output = tools::output(tool);
    let failed = |text: String| panes::failure(name("error"), text, c);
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
        View::WebSearch => panes::web::search(id, tool, window, cx),
        View::WebFetch => panes::web::fetch(id, tool, window, cx),
        View::Fetch => panes::web::plain_fetch(id, tool, &output, window, cx),
        View::Questions => panes::questions::draw(id, tool, cx),
        // Drawn before this, with the name of its element.
        View::Browser => Empty.into_any_element(),
        View::Harness => panes::served::ours(id, tool, window, cx),
        View::Mcp => panes::served::theirs(id, tool, window, cx),
        View::Launch => {
            let brief = if around.asked { None } else { panes::handed::brief(id, tool, window, cx) };
            let told = panes::handed::told(id, tool, window, cx);
            col().w_full().gap(px(8.)).children(brief).children(told).into_any_element()
        }
        View::Message => panes::handed::message(id, tool, window, cx),
        _ if tool.failed() && !output.trim().is_empty() && !matches!(view, View::Script) => {
            let input = given(tool);
            col().w_full().gap(px(8.)).when_some(input.filter(|_| view == View::Plain), |d, input| d.child(panes::part("Input", c.muted_fg, panes::code_pane(name("in"), input, c)))).child(div().when(view.fills(), |d| d.p(px(10.))).child(failed(output))).into_any_element()
        }
        View::Read => {
            let path = tools::heading(tool).file.unwrap_or_default();
            let first = tool.raw_input["offset"].as_u64().unwrap_or(1).max(1) as usize;
            panes::read(id, output, first, tools::language(&path), window, cx)
        }
        View::Search => panes::matches(id, tool, &tools::found(tool), window, cx),
        View::Script => script(id, &tools::text_of(&tool.raw_input["code"]).unwrap_or_default(), &output, tool.failed(), c, window, cx),
        View::Todos => crate::todos::call(id, tool, &around.before, window, cx),
        View::ToolSearch => panes::brought::found_tools(id, tool, cx),
        View::Findings => panes::brought::findings(id, tool, cx),
        View::Skill => panes::brought::skill(id, tool, &around.thread, cx),
        View::Plan => prose(name("plan"), tools::text_of(&tool.raw_input["plan"]).unwrap_or_default(), false, cx).into_any_element(),
        View::Plain => {
            let input = given(tool);
            let markdown = vendor(&tool.meta, "daedalus")["format"] == "markdown";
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
