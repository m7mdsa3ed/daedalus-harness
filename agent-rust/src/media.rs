//! What tools answered with that is not words.
//!
//! It goes two ways. A tool message carries text only, so the model is given it
//! with the next step, as the user's. The reader gets the images on the row of
//! the call that returned them.

use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

pub struct Media {
    pub tool: String,
    pub data: String,
    pub media_type: String,
}

#[derive(Clone, Default)]
pub struct Returned {
    media: Rc<RefCell<Vec<Media>>>,
    /// By the call's id, until its row says it is done.
    images: Rc<RefCell<HashMap<String, Vec<Value>>>>,
}

impl Returned {
    /// For the model and the reader. `media` is `(data, type)`.
    pub fn keep(&self, call: &str, tool: &str, media: Vec<(String, String)>) {
        for (data, media_type) in media {
            self.show(call, &data, &media_type);
            self.media.borrow_mut().push(Media { tool: tool.into(), data, media_type });
        }
    }

    /// For the reader alone. A row has no place for a sound.
    pub fn show(&self, call: &str, data: &str, media_type: &str) {
        if media_type.starts_with("image/") {
            let image = json!({ "type": "content", "content": { "type": "image", "data": data, "mimeType": media_type } });
            self.images.borrow_mut().entry(call.into()).or_default().push(image);
        }
    }

    pub fn take_media(&self) -> Vec<Media> {
        self.media.take()
    }

    /// Taken once: they are large, and nothing else reads them.
    pub fn take_images(&self, call: &str) -> Vec<Value> {
        self.images.borrow_mut().remove(call).unwrap_or_default()
    }

    pub fn clear(&self) {
        self.media.borrow_mut().clear();
        self.images.borrow_mut().clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_model_gets_all_of_it_and_the_row_its_images_once() {
        let returned = Returned::default();
        let two = vec![("AAAA".into(), "image/png".into()), ("BBBB".into(), "audio/wav".into())];
        returned.keep("c", "t", two);
        returned.show("d", "CCCC", "image/png");
        let image = |data: &str| json!({ "type": "content", "content": { "type": "image", "data": data, "mimeType": "image/png" } });
        assert_eq!([returned.take_images("c"), returned.take_images("c"), returned.take_images("d")], [vec![image("AAAA")], vec![], vec![image("CCCC")]]);
        assert_eq!(returned.take_media().iter().map(|m| m.data.as_str()).collect::<Vec<_>>(), ["AAAA", "BBBB"]);
    }
}
