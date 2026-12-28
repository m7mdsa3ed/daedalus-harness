//! What a call brought in or found: a skill, tools that were held back, the findings of a review. A port
//! of those views in client/src/components/tool-views/structured.tsx.

use super::{SHORT, name, web::{page, waiting}, worded};
use crate::{
    coming, i,
    pages::{failed, fetch},
    theme::{Colors, MONO, colors, px},
    tools::{self, ToolRef},
    ui::{self, col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};

fn quiet(text: impl Into<SharedString>, c: &Colors) -> AnyElement {
    div().text_size(px(12.)).line_height(px(18.)).text_color(c.muted_fg).child(text.into()).into_any_element()
}

fn listed(id: &str, lines: Vec<Div>, c: &Colors) -> AnyElement {
    let lines = lines.into_iter().enumerate().map(|(n, d)| d.w_full().gap(px(4.)).px(px(12.)).py(px(8.)).when(n > 0, |d| d.border_t_1().border_color(c.border)));
    div().w_full().rounded(px(9.)).bg(c.muted).overflow_hidden().child(ui::scroller(name(id, "list"), worded(col()).w_full().children(lines)).tall(SHORT).wraps(true)).into_any_element()
}

pub fn found_tools(id: &str, tool: &ToolRef, cx: &App) -> AnyElement {
    let c = colors(cx);
    let found = tools::tool_search(tool).unwrap_or_default().tools;
    if found.is_empty() {
        return if tool.active() { waiting(id, &c).into_any_element() } else { quiet("No tool matched.", &c) };
    }
    let lines = found.into_iter().map(|(full, about)| {
        let (server, label) = match tools::parse_mcp(&full) {
            Some((server, leaf)) if !leaf.is_empty() => (Some(tools::words(&server)), tools::words(&leaf)),
            _ => (None, full),
        };
        col()
            .child(row().min_w_0().gap(px(8.)).child(icon(i!("plug-zap"), 14., c.muted_fg)).child(div().min_w_0().truncate().font_family(MONO).text_size(px(12.)).child(label)).children(server.map(|s| ui::badge(s, c.lift, c.muted_fg))))
            .children(about.map(|text| div().w_full().line_clamp(2).text_ellipsis().text_size(px(12.)).line_height(px(16.)).text_color(c.muted_fg).child(text)))
    });
    listed(id, lines.collect(), &c)
}

pub fn findings(id: &str, tool: &ToolRef, cx: &App) -> AnyElement {
    let c = colors(cx);
    let found = tools::findings(tool).unwrap_or_default();
    if found.is_empty() {
        return quiet("No findings.", &c);
    }
    let lines = found.into_iter().map(|f| {
        let place = format!("{}{}", tools::short_path(&f.file, 48), f.line.map_or(String::new(), |n| format!(":{n}")));
        col()
            .child(row().min_w_0().gap(px(8.)).text_size(px(12.)).text_color(c.muted_fg).child(icon(i!("file-text"), 12., c.muted_fg)).child(div().min_w_0().truncate().font_family(MONO).child(place)).children(f.category.map(|t| ui::badge(t, c.lift, c.muted_fg))).children(f.verdict.map(|v| div().flex_shrink_0().child(v.to_lowercase()))))
            .child(div().w_full().child(f.summary))
    });
    listed(id, lines.collect(), &c)
}

pub fn skill(id: &str, tool: &ToolRef, thread: &str, cx: &App) -> AnyElement {
    let Some(skill) = tools::skill(tool) else { return Empty.into_any_element() };
    let c = colors(cx);
    let (tone, active) = (c.kind_switch, tool.active());
    let said = tools::output(tool);
    // A tool for it only says that it was launched: the words are the library's.
    let path = (!active && !thread.is_empty() && !said.trim().contains('\n')).then(|| format!("/api/sessions/{thread}/skills/{}/content", crate::net::encode(&skill.name)));
    let answer = path.as_ref().and_then(|path| fetch(path, cx));
    let reading = answer.is_none() && path.as_ref().is_some_and(|path| failed(path, cx).is_none());
    let kept = answer.and_then(|v| v["content"].as_str().map(str::to_string)).filter(|t| !t.is_empty());
    let body = tools::skill_body(kept.as_deref().unwrap_or(&said)).to_string();
    let about = skill.description.or_else(|| active.then(|| "Preparing skill instructions for this turn".into()));
    div()
        .flex()
        .items_start()
        .w_full()
        .gap(px(12.))
        .p(px(12.))
        .rounded(px(12.))
        .border_1()
        .border_color(tone.opacity(if active { 0.35 } else { 0.2 }))
        .when(active, |d| d.border_dashed())
        .bg(tone.opacity(if active { 0.06 } else { 0.04 }))
        .child(row().flex_shrink_0().size(px(28.)).justify_center().rounded(px(8.)).bg(tone.opacity(0.1)).child(if active { ui::spinner(14., tone).into_any_element() } else { icon(i!("sparkles"), 14., tone).into_any_element() }))
        .child(
            col()
                .flex_1()
                .min_w_0()
                .gap(px(8.))
                .child(worded(row()).flex_wrap().gap(px(8.)).child(div().font_weight(FontWeight::MEDIUM).child(skill.name)).when(active, |d| d.child(ui::badge("Loading", tone.opacity(0.1), tone))).children(skill.args.map(|a| ui::badge(a, c.lift, c.muted_fg).font_family(MONO))))
                .children(about.map(|t| quiet(t, &c)))
                .when(reading, |d| d.child(coming::lines("skill-coming", 4, 420., &c)))
                .when(!reading && !body.is_empty(), |d| d.child(page(name(id, "skill"), body, cx))),
        )
        .into_any_element()
}
