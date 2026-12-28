//! The parts of an answer that are not words: a picture, a sound, a file. A port of ContentBlockView in
//! client/src/components/tool-parts.tsx.

use super::{code_pane, name, web::link};
use crate::{
    i, steps,
    theme::{Colors, MONO, colors, px},
    tools::{self, ToolRef},
    ui::{self, col, icon, row},
    zoom,
};
use gpui_kit::*;
use serde_json::Value;

/// A picture that came inside the answer, kept decoded with the row that shows it.
/// It is as large as it fits, and a click looks at it closely.
pub fn picture(id: &str, title: &'static str, block: &Value, tall: f32, window: &mut Window, cx: &mut App) -> Option<AnyElement> {
    use base64::Engine as _;
    let data = block["data"].as_str()?;
    let kind = block["mimeType"].as_str().or(block["mime_type"].as_str())?;
    let held = window.use_keyed_state(name(id, &format!("picture-{}", data.len())), cx, |_, _| {
        base64::engine::general_purpose::STANDARD.decode(data.trim()).ok().and_then(|bytes| ui::image_of(kind, bytes))
    });
    let image = held.read(cx).clone()?;
    let c = colors(cx);
    let place = row().debug_selector(|| format!("picture-{id}")).w_full();
    let source = ImageSource::Image(image);
    let Some(whole) = zoom::measured(&source, window, cx) else { return Some(place.into_any_element()) };
    let ring = ui::ring(&c);
    let drawn = img(source.clone()).absolute().inset_0().size_full().rounded(px(9.)).border_1().border_color(c.border).object_fit(ObjectFit::Contain);
    let pressed = steps::reach(div().id(name(id, "look")).role(Role::Button).aria_label(format!("{title}, open it")).rounded(px(9.)).cursor_pointer(), &c)
        // The picture would lie over a ring inside its edges.
        .focus_visible(move |s| s.shadow(ring))
        .child(drawn)
        .on_click(move |_, window, cx| {
            cx.stop_propagation();
            zoom::open(title.into(), source.clone(), None, window, cx);
        });
    Some(place.child(ui::frame(whole, tall, pressed)).into_any_element())
}

fn line(glyph: ui::Glyph, words: String, c: &Colors) -> AnyElement {
    row().w_full().min_w_0().gap(px(6.)).font_family(MONO).text_size(px(12.)).line_height(px(20.)).text_color(c.muted_fg).child(icon(glyph, 12., c.muted_fg)).child(div().min_w_0().truncate().child(words)).into_any_element()
}

fn block(id: &str, block: &Value, window: &mut Window, cx: &mut App) -> Option<AnyElement> {
    let c = colors(cx);
    let kind = block["mimeType"].as_str().unwrap_or_default();
    match block["type"].as_str()? {
        "image" => Some(picture(id, "Picture", block, 256., window, cx).unwrap_or_else(|| line(i!("image-off"), format!("Image \u{b7} {kind}"), &c))),
        "audio" => Some(line(i!("file"), format!("Audio \u{b7} {kind} \u{b7} {}", ui::bytes(block["data"].as_str().map_or(0, str::len) as u64 * 3 / 4)), &c)),
        "resource_link" => {
            let uri = block["uri"].as_str()?;
            let label = block["name"].as_str().filter(|n| !n.is_empty()).unwrap_or(uri);
            Some(if uri.starts_with("http") { div().flex().w_full().font_family(MONO).text_size(px(12.)).text_color(c.primary).child(link(name(id, "link"), label, uri)).into_any_element() } else { line(i!("file-text"), label.into(), &c) })
        }
        "resource" => {
            let held = &block["resource"];
            let uri = held["uri"].as_str().unwrap_or("Resource");
            Some(match held["text"].as_str() {
                Some(text) => col().w_full().gap(px(4.)).child(line(i!("file-text"), uri.into(), &c)).child(code_pane(name(id, "text"), text.to_string(), &c)).into_any_element(),
                None => line(i!("file"), held["mimeType"].as_str().map_or_else(|| uri.to_string(), |m| format!("{uri} \u{b7} {m}")), &c),
            })
        }
        _ => None,
    }
}

pub fn draw(id: &str, tool: &ToolRef, window: &mut Window, cx: &mut App) -> Vec<AnyElement> {
    tools::media(tool).into_iter().enumerate().filter_map(|(n, part)| block(&format!("{id}-part-{n}"), part, window, cx)).collect()
}
