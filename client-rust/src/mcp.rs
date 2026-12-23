//! What an MCP server offers, both sides of each contract: what a tool takes and what it answers.

use crate::theme::px;
use crate::{
    i,
    pages::{fetch, waiting},
    store::store,
    theme::{Colors, MONO, colors},
    ui::{self, badge, col, icon, row},
};
use crate::ui::Input;
use gpui_kit::{component::input::{InputEvent, InputState}, prelude::FluentBuilder as _, *};
use serde_json::Value;

pub struct Catalog {
    id: String,
    query: Entity<InputState>,
    open: Option<String>,
}

/// A JSON schema's own fields: name, type, whether it must be given, and what it is.
fn fields(schema: &Value) -> Vec<(String, String, bool, String)> {
    let must: Vec<&str> = schema["required"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    let kind = |v: &Value| match (&v["type"], v["enum"].as_array()) {
        (_, Some(options)) => options.iter().map(|o| o.as_str().map_or(o.to_string(), str::to_string)).collect::<Vec<_>>().join(" | "),
        (Value::String(t), _) if t == "array" => format!("list of {}", v["items"]["type"].as_str().unwrap_or("anything")),
        (Value::String(t), _) => t.clone(),
        (Value::Array(many), _) => many.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" | "),
        _ => "anything".into(),
    };
    schema["properties"].as_object().into_iter().flatten().map(|(name, v)| (name.clone(), kind(v), must.contains(&name.as_str()), v["description"].as_str().unwrap_or_default().to_string())).collect()
}

impl Catalog {
    pub fn new(id: String, window: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        let query = cx.new(|cx| InputState::new(window, cx).placeholder("Find a tool, a prompt or a resource"));
        cx.subscribe(&query, |_, _, event: &InputEvent, cx| if matches!(event, InputEvent::Change) { cx.notify() }).detach();
        Self { id, query, open: None }
    }

    fn table(title: &'static str, list: Vec<(String, String, bool, String)>, c: &Colors) -> Option<Div> {
        (!list.is_empty()).then(|| {
            col().gap(px(5.)).child(div().text_size(px(12.)).text_color(c.muted_fg).child(title)).children(list.into_iter().map(|(name, kind, must, about)| {
                col()
                    .pl(px(10.))
                    .border_l_2()
                    .border_color(c.border)
                    .child(row().gap(px(8.)).text_size(px(12.5)).child(div().font_family(MONO).child(name)).child(div().min_w_0().truncate().text_color(c.muted_fg).child(kind)).when(must, |d| d.child(badge("needed", c.warning.opacity(0.12), c.warning))))
                    .when(!about.is_empty(), |d| d.child(div().text_size(px(12.5)).line_height(px(18.)).text_color(c.muted_fg).child(about)))
            }))
        })
    }

    fn group(&self, title: &'static str, kind: &'static str, glyph: ui::Glyph, list: &Value, needle: &str, c: &Colors, cx: &Context<Self>) -> Option<AnyElement> {
        let words = |v: &Value| v.as_str().unwrap_or_default().to_string();
        let rows: Vec<AnyElement> = list
            .as_array()?
            .iter()
            .filter(|e| needle.is_empty() || format!("{} {}", words(&e["name"]), words(&e["description"])).to_lowercase().contains(needle))
            .map(|entry| {
                let (name, about) = (words(&entry["name"]), words(&entry["description"]));
                let id = format!("{kind}:{name}:{}", words(&entry["uri"]));
                let on = self.open.as_ref() == Some(&id);
                let click = id.clone();
                let args = entry["arguments"].as_array().into_iter().flatten().map(|a| (words(&a["name"]), "text".into(), a["required"] == true, words(&a["description"]))).collect();
                col()
                    .id(SharedString::from(id))
                    .px(px(14.))
                    .py(px(9.))
                    .gap(px(8.))
                    .cursor_pointer()
                    .hover(|s| s.bg(c.hover))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.open = if this.open.as_ref() == Some(&click) { None } else { Some(click.clone()) };
                        cx.notify();
                    }))
                    .child(row().gap(px(10.)).child(icon(glyph, 15., c.muted_fg)).child(div().flex_shrink_0().font_family(MONO).text_size(px(12.5)).child(name)).when(!on, |d| d.child(div().flex_1().min_w_0().truncate().text_size(px(12.5)).text_color(c.muted_fg).child(crate::tools::first_line(&about)))))
                    .when(on, |d| {
                        d.child(
                            col()
                                .pl(px(25.))
                                .gap(px(12.))
                                .when(!about.is_empty(), |d| d.child(div().text_size(px(13.)).line_height(px(19.)).child(about)))
                                .when_some(entry["uri"].as_str(), |d, uri| d.child(div().font_family(MONO).text_size(px(12.)).text_color(c.muted_fg).child(uri.to_string())))
                                .children(Self::table("Takes", fields(&entry["inputSchema"]), c))
                                .children(Self::table("Takes", args, c))
                                .children(Self::table("Answers", fields(&entry["outputSchema"]), c)),
                        )
                    })
                    .into_any_element()
            })
            .collect();
        let count = rows.len();
        (count > 0).then(|| ui::section(format!("{title} \u{b7} {count}"), c).child(ui::rows(c, rows)).into_any_element())
    }
}

impl Render for Catalog {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let path = format!("/api/mcp-servers/{}/catalog", crate::net::encode(&self.id));
        let Some(answer) = fetch(&path, cx) else { return waiting(&path, &c, cx) };
        if let Some(error) = answer["error"].as_str() {
            return ui::notice(i!("circle-alert"), c.destructive, "It didn't answer", error.to_string(), &c).into_any_element();
        }
        let needle = self.query.read(cx).value().trim().to_lowercase();
        let groups: Vec<AnyElement> = [
            self.group("Tools", "tool", i!("wrench"), &answer["tools"], &needle, &c, cx),
            self.group("Prompts", "prompt", i!("message-square"), &answer["prompts"], &needle, &c, cx),
            self.group("Resources", "resource", i!("file"), &answer["resources"], &needle, &c, cx),
            self.group("Resource templates", "template", i!("folder"), &answer["resourceTemplates"], &needle, &c, cx),
        ]
        .into_iter()
        .flatten()
        .collect();
        col()
            .gap(px(18.))
            .when(answer["serverInfo"].is_object(), |d| d.child(div().text_size(px(13.)).text_color(c.muted_fg).child(format!("{} {}", answer["serverInfo"]["name"].as_str().unwrap_or_default(), answer["serverInfo"]["version"].as_str().unwrap_or_default()))))
            .child(Input::new(&self.query).cleanable(true))
            .when_some(answer["instructions"].as_str().filter(|t| !t.trim().is_empty()), |d, text| d.child(ui::section("How it says to use it", &c).child(div().px(px(14.)).py(px(10.)).rounded(px(12.)).bg(c.muted.opacity(0.5)).text_size(px(13.)).line_height(px(19.)).line_clamp(8).child(text.to_string()))))
            .map(|d| if groups.is_empty() { d.child(ui::empty(i!("search"), "Nothing here", "This server offers nothing by that name.", &c)) } else { d.children(groups) })
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_schema_reads_as_its_fields() {
        let schema = serde_json::json!({"required": ["a"], "properties": {"a": {"type": "string", "description": "A"}, "b": {"enum": ["x", "y"]}, "c": {"type": "array", "items": {"type": "integer"}}, "d": {}}});
        let read: Vec<(String, String, bool)> = fields(&schema).into_iter().map(|f| (f.0, f.1, f.2)).collect();
        assert_eq!(read, [("a".into(), "string".into(), true), ("b".into(), "x | y".into(), false), ("c".into(), "list of integer".into(), false), ("d".into(), "anything".into(), false)]);
        assert!(fields(&Value::Null).is_empty());
    }
}

/// A server of the harness's own, by the name its calls carry.
pub fn is_ours(name: &str) -> bool {
    matches!(name.to_lowercase().replace(['-', '_'], " ").as_str(), "harness" | "agents" | "plan" | "knowledge")
}
