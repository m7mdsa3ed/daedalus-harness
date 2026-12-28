//! Images made to fit what a provider takes.

use crate::messages::kind;
use crate::util::Json;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, codecs::jpeg::JpegEncoder, imageops::FilterType};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::Cursor;
use std::sync::{Arc, LazyLock, Mutex};

/// The longest side a provider takes. Anthropic refuses the whole request past
/// 8000, or past 3000 once it holds more than 20 images. The lower one is kept
/// from the first image on: its models see no more than 2576, and a limit that
/// changed at the 21st would send the older images anew and lose the cache.
const MAX_SIDE: u32 = 3000;

/// The image types every provider takes.
const TAKEN: [&str; 4] = ["image/jpeg", "image/png", "image/gif", "image/webp"];

type Fitted = Option<Arc<(String, &'static str)>>;

/// What each image became, by its bytes: the history is sent again on every
/// step, and the same picture is in it every time.
static FITTED: LazyLock<Mutex<HashMap<(u64, usize), Fitted>>> = LazyLock::new(Mutex::default);

/// Every image of a request, inside the provider's limit. Done to the request
/// and not to the history: an image already saved in a session (a full-page
/// screenshot a tool returned) is refused on every request after it, so a check
/// at the door it came in by would leave that thread stuck.
pub async fn fit(messages: &mut [Value]) {
    for part in messages.iter_mut().filter_map(|m| m["content"].as_array_mut()).flatten() {
        if kind(part) != "file" || !part.text("mediaType").is_some_and(|m| m.starts_with("image")) {
            continue;
        }
        let Some(data) = part.text("data").filter(|d| !d.starts_with("http://") && !d.starts_with("https://")) else { continue };
        let mut hasher = DefaultHasher::new();
        data.hash(&mut hasher);
        let key = (hasher.finish(), data.len());
        let known = FITTED.lock().expect("the images").get(&key).cloned();
        let fitted = match known {
            Some(fitted) => fitted,
            None => {
                let data = data.to_string();
                // Decoding a tall page takes long enough to hold up every other session.
                let fitted = tokio::task::spawn_blocking(move || shrink(&data)).await.ok().flatten().map(Arc::new);
                FITTED.lock().expect("the images").insert(key, fitted.clone());
                fitted
            }
        };
        if let Some(small) = fitted {
            part["data"] = small.0.as_str().into();
            part["mediaType"] = small.1.into();
        }
        let media = super::media_type(part);
        if !TAKEN.contains(&media.as_str()) {
            *part = json!({ "type": "text", "text": format!("[an image not shown: the model cannot read {media}]") });
        }
    }
}

/// Nothing for an image that fits, and for one that cannot be read: the
/// provider says what is wrong with that better than a guess here would.
fn shrink(data: &str) -> Option<(String, &'static str)> {
    let bytes = STANDARD.decode(data).ok()?;
    match smaller(&bytes) {
        Ok(small) => small.map(|(bytes, kind)| (STANDARD.encode(bytes), kind)),
        Err(err) => {
            eprintln!("could not check an image's size: {err}");
            None
        }
    }
}

fn smaller(bytes: &[u8]) -> image::ImageResult<Option<(Vec<u8>, &'static str)>> {
    let reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
    let format = reader.format();
    let jpeg = format == Some(ImageFormat::Jpeg);
    let mut decoder = reader.into_decoder()?;
    let (width, height) = decoder.dimensions();
    // A BMP is redone as a PNG whatever its size: no provider takes one.
    if width.max(height) <= MAX_SIDE && format != Some(ImageFormat::Bmp) {
        return Ok(None);
    }
    let turned = decoder.orientation()?;
    let mut picture = DynamicImage::from_decoder(decoder)?;
    picture.apply_orientation(turned);
    if width.max(height) > MAX_SIDE {
        picture = picture.resize(MAX_SIDE, MAX_SIDE, FilterType::Lanczos3);
    }
    let mut out = Cursor::new(Vec::new());
    if jpeg {
        picture.write_with_encoder(JpegEncoder::new_with_quality(&mut out, 85))?;
    } else {
        picture.write_to(&mut out, ImageFormat::Png)?;
    }
    eprintln!("image of {width}x{height} remade: a provider takes {MAX_SIDE} a side and no BMP");
    Ok(Some((out.into_inner(), if jpeg { "image/jpeg" } else { "image/png" })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn picture(width: u32, height: u32, format: ImageFormat) -> String {
        let mut out = Cursor::new(Vec::new());
        DynamicImage::new_rgb8(width, height).write_to(&mut out, format).unwrap();
        STANDARD.encode(out.into_inner())
    }

    fn size(part: &Value) -> (u32, u32) {
        let bytes = STANDARD.decode(part.text("data").unwrap()).unwrap();
        ImageReader::new(Cursor::new(bytes)).with_guessed_format().unwrap().into_dimensions().unwrap()
    }

    #[tokio::test]
    async fn only_an_image_past_the_limit_is_changed() {
        let part = |data: &str, kind: &str| json!({ "type": "file", "mediaType": kind, "data": data });
        let fits = part(&picture(20, 3000, ImageFormat::Png), "image/png");
        let broken = part("AAAA", "image/png");
        let mut messages = vec![
            json!({ "role": "user", "content": "words" }),
            json!({ "role": "user", "content": [
                { "type": "text", "text": "look" }, fits, broken,
                part(&picture(713, 10638, ImageFormat::Jpeg), "image/jpeg"),
                part(&picture(16000, 10, ImageFormat::Png), "image"),
            ] }),
        ];
        fit(&mut messages).await;
        let content = &messages[1]["content"];
        assert_eq!((&content[1], &content[2]), (&fits, &broken));
        assert_eq!((size(&content[3]), content[3].text("mediaType")), ((201, 3000), Some("image/jpeg")));
        assert_eq!((size(&content[4]), content[4].text("mediaType")), ((3000, 2), Some("image/png")));
    }

    #[tokio::test]
    async fn a_type_no_provider_takes_is_converted_or_named() {
        let mut messages = vec![json!({ "role": "user", "content": [
            { "type": "file", "mediaType": "image/bmp", "data": picture(4, 5, ImageFormat::Bmp) },
            { "type": "file", "mediaType": "image/svg+xml", "data": "PHN2Zy8+" },
        ] })];
        fit(&mut messages).await;
        let content = &messages[0]["content"];
        assert_eq!((size(&content[0]), content[0].text("mediaType")), ((4, 5), Some("image/png")));
        assert_eq!(content[1].text("type"), Some("text"));
    }
}
