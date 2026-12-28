//! What a theme says about the look beside its colours, and what of it this device has set for itself.
//!
//! `Prefs` always holds the look that is on. A part the device has not chosen is the theme's, taken
//! again whenever the theme changes. A part somebody changed here is `chosen`, and stays through every theme.

use crate::prefs::{ComposerLook, Prefs};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Part {
    Size,
    Spacing,
    Width,
    Page,
    Blur,
    Composer,
    Effect,
    Steps,
}

/// Every part, by the name its setting has.
pub const PARTS: [(Part, &str); 8] = [
    (Part::Size, "Text size"),
    (Part::Spacing, "Spacing"),
    (Part::Width, "Thread width"),
    (Part::Page, "Page"),
    (Part::Blur, "Blur"),
    (Part::Composer, "Composer"),
    (Part::Effect, "While a turn runs"),
    (Part::Steps, "Tool step design"),
];

/// The half of a composer's look that is only there while a turn runs.
fn take_effect(to: &mut ComposerLook, from: &ComposerLook) {
    (to.effect, to.scope, to.reach, to.pace, to.strength, to.hues) = (from.effect, from.scope, from.reach, from.pace, from.strength, from.hues);
}

impl Part {
    fn take(self, to: &mut Prefs, from: &Prefs) {
        match self {
            Part::Size => to.text_size = from.text_size,
            Part::Spacing => to.compact = from.compact,
            Part::Width => to.chat_width = from.chat_width,
            Part::Page => to.floating = from.floating,
            Part::Blur => to.blur = from.blur,
            Part::Composer => {
                let was = std::mem::replace(&mut to.composer, from.composer.clone());
                take_effect(&mut to.composer, &was);
            }
            Part::Effect => take_effect(&mut to.composer, &from.composer),
            Part::Steps => to.steps = from.steps,
        }
    }

    fn same(self, a: &Prefs, b: &Prefs) -> bool {
        let mut with = a.clone();
        self.take(&mut with, b);
        with == *a
    }
}

/// The look a theme's `base` asks for. What it does not name, or names in a word this build does not
/// know, is as the app comes. The first five keys are the web client's too; it passes over the others.
fn themed(base: &Value) -> Prefs {
    fn read<T: DeserializeOwned>(base: &Value, key: &str) -> Option<T> {
        serde_json::from_value(base.get(key)?.clone()).ok()
    }
    let word = |key: &str| base.get(key).and_then(Value::as_str).unwrap_or_default();
    let mut p = Prefs::default();
    match word("text") {
        "compact" => p.text_size = 94,
        "large" => p.text_size = 106,
        "larger" => p.text_size = 113,
        _ => {}
    }
    match word("density") {
        "compact" => p.compact = true,
        "airy" => p.compact = false,
        _ => {}
    }
    match word("width") {
        "narrow" => p.chat_width = 640,
        "wide" => p.chat_width = 920,
        "full" => p.chat_width = 1300,
        _ => {}
    }
    match word("blur") {
        "none" => p.blur = false,
        "light" | "medium" | "heavy" => p.blur = true,
        _ => {}
    }
    match word("page") {
        "card" => p.floating = true,
        "flush" => p.floating = false,
        _ => {}
    }
    if let Some(steps) = read(base, "steps") {
        p.steps = steps;
    }
    // A theme's values are all strings, so the box is written as JSON in one. `composer` is the web
    // client's word for the box's corner.
    if let Ok(look) = serde_json::from_str::<ComposerLook>(word("box")) {
        p.composer = look;
        take_effect(&mut p.composer, &ComposerLook::default());
    }
    let look = &mut p.composer;
    look.effect = read(base, "effect").unwrap_or(look.effect);
    look.scope = read(base, "effect-scope").unwrap_or(look.scope);
    look.reach = read(base, "effect-reach").unwrap_or(look.reach);
    look.pace = read(base, "effect-pace").unwrap_or(look.pace);
    look.strength = read(base, "effect-strength").unwrap_or(look.strength);
    look.hues = read(base, "effect-hues").unwrap_or(look.hues);
    p
}

/// Put a theme's look on, all but what is chosen here. Preferences kept before themes had a look say
/// nothing of what was chosen: whatever differs from the theme is, so nothing moves by itself.
pub fn wear(p: &mut Prefs, base: &Value) {
    let theme = themed(base);
    let chosen = p.chosen.take().unwrap_or_else(|| PARTS.iter().map(|(part, _)| *part).filter(|part| !part.same(p, &theme)).collect());
    for (part, _) in PARTS.iter().filter(|(part, _)| !chosen.contains(part)) {
        part.take(p, &theme);
    }
    p.chosen = Some(chosen);
}

/// What an edit changed is chosen from then on.
pub fn mark(p: &mut Prefs, before: &Prefs) {
    let changed: Vec<Part> = PARTS.iter().map(|(part, _)| *part).filter(|part| !part.same(p, before)).collect();
    p.chosen.get_or_insert_default().extend(changed);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::prefs::{Effect, Layout, Reach, Steps};
    use serde_json::json;

    fn chosen(p: &Prefs) -> Vec<Part> {
        p.chosen.iter().flatten().copied().collect()
    }

    #[test]
    fn what_was_set_before_stays_and_the_rest_is_the_themes() {
        let mut p = Prefs { chat_width: 920, steps: Steps::Timeline, ..Default::default() };
        wear(&mut p, &Value::Null);
        assert_eq!(chosen(&p), [Part::Width, Part::Steps]);
        wear(&mut p, &json!({"width": "narrow", "density": "airy", "steps": "cards", "page": "card"}));
        assert_eq!((p.chat_width, p.compact, p.steps, p.floating), (920, false, Steps::Timeline, true));
        // Back to a theme that says nothing, what the last one said is gone.
        wear(&mut p, &Value::Null);
        assert_eq!((p.chat_width, p.compact, p.floating), (920, true, false));
    }

    #[test]
    fn a_theme_worn_before_it_had_a_look_moves_nothing() {
        let mut p = Prefs::default();
        wear(&mut p, &json!({"width": "narrow", "blur": "none", "density": "compact"}));
        assert_eq!((p.chat_width, p.blur), (748, true));
        assert_eq!(chosen(&p), [Part::Width, Part::Blur]);
    }

    #[test]
    fn a_change_is_chosen_until_it_is_let_go() {
        let base = json!({"width": "narrow"});
        let mut p = Prefs { chosen: Some(Default::default()), ..Default::default() };
        wear(&mut p, &base);
        let before = p.clone();
        p.chat_width = 1300;
        mark(&mut p, &before);
        wear(&mut p, &base);
        assert_eq!((p.chat_width, chosen(&p)), (1300, vec![Part::Width]));
        p.follow(Part::Width);
        wear(&mut p, &base);
        assert_eq!((p.chat_width, chosen(&p)), (640, vec![]));
    }

    #[test]
    fn the_box_and_what_it_wears_are_two_parts() {
        let look = ComposerLook { layout: Some(Layout::Line), ..Default::default() };
        let base = json!({"box": serde_json::to_string(&look).unwrap(), "effect": "aurora", "effect-reach": "whole", "effect-pace": "slow", "steps": "no such design"});
        let mut p = Prefs { chosen: Some([Part::Effect].into()), ..Default::default() };
        p.composer.effect = Effect::Rain;
        wear(&mut p, &base);
        assert_eq!((p.composer.layout(), p.composer.effect, p.steps), (Layout::Line, Effect::Rain, Steps::Stage));
        p.follow(Part::Effect);
        wear(&mut p, &base);
        assert_eq!((p.composer.layout(), p.composer.effect, p.composer.reach), (Layout::Line, Effect::Aurora, Reach::Whole));
    }
}
