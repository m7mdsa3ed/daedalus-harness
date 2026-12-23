//! What there is to draw on the canvas, worked out once for a draft: every card with its words
//! broken into the lines it will show, every line between them, and the frames behind them. All in
//! flow units, so moving about and zooming only scale it.

use super::{
    meta::{self, Face, FactTone, Port, Pt, TEXT_W},
    model::{self, Types, handler_card, interrupt_card, list, nodes, text, trigger_card},
    readable,
    structure::{self, Frame, Paint, Section},
    wires::{self, Activity, Rects, Wire},
};
use crate::{i, ui::Glyph};
use serde_json::Value;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Kind {
    Step,
    Trigger,
    Interrupt,
    Handler,
    Note,
}

#[derive(Clone, Default, Debug, PartialEq)]
pub struct Words {
    pub lines: Vec<String>,
    /// All of it, when it did not fit.
    pub whole: Option<String>,
}

impl Words {
    pub(crate) fn new(source: &str, face: Face, room: f32, most: usize) -> Self {
        let (lines, more) = meta::broken(source, face, room, most);
        Self { lines, whole: more.then(|| source.to_string()) }
    }
}

/// A line of an event's card: one of the steps it runs.
pub struct Row {
    pub glyph: Glyph,
    pub cat: String,
    pub name: Words,
    pub what: Words,
    pub height: f32,
}

/// A signal that hears what a step sends out, or is run by it.
#[derive(Clone, Debug, PartialEq)]
pub struct Reach {
    pub id: Option<String>,
    pub name: String,
    pub how: String,
    pub own: bool,
}

pub struct Card {
    pub id: String,
    pub kind: Kind,
    pub rect: Frame,
    pub cat: String,
    pub glyph: Glyph,
    pub pill: String,
    pub name: String,
    pub title: Words,
    pub said: Words,
    /// Said as a sentence, and what it was made from.
    pub prose: bool,
    pub raw: Option<String>,
    pub notes: Words,
    /// The notes are a person's own and not what its kind says of itself.
    pub own_notes: bool,
    pub rules: (Vec<(String, String)>, usize),
    pub facts: Vec<(String, FactTone)>,
    pub ports: Vec<Port>,
    /// Where the strip of branches starts, down from the top.
    pub strip: Option<f32>,
    pub way_in: Option<Pt>,
    pub ways_out: Vec<(String, Pt)>,
    pub section: Option<(String, Paint)>,
    /// The first step, when no trigger's card says so.
    pub start: bool,
    /// A trigger that can be fired by hand.
    pub fires: bool,
    pub reach: Option<(String, Vec<Reach>)>,
    pub when: Option<(Words, bool, f32)>,
    pub rows: Vec<Row>,
    pub how: Words,
}

impl Card {
    fn new(id: String, kind: Kind, rect: Frame, cat: &str, glyph: Glyph, pill: &str) -> Self {
        Self {
            id,
            kind,
            rect,
            cat: cat.into(),
            glyph,
            pill: pill.into(),
            name: String::new(),
            title: Words::default(),
            said: Words::default(),
            prose: false,
            raw: None,
            notes: Words::default(),
            own_notes: false,
            rules: Default::default(),
            facts: Vec::new(),
            ports: Vec::new(),
            strip: None,
            way_in: None,
            ways_out: Vec::new(),
            section: None,
            start: false,
            fires: false,
            reach: None,
            when: None,
            rows: Vec::new(),
            how: Words::default(),
        }
    }
    fn head(&mut self, name: String, said: &str, prose: bool, room: f32) {
        self.title = Words::new(&name, Face::Title, room, usize::MAX);
        self.said = Words::new(said, if prose { Face::Prose } else { Face::Mono }, room, meta::MAX_LINES);
        (self.name, self.prose) = (name, prose);
    }
    /// Whether it takes part in the flow, and is not only about it.
    pub fn flows(&self) -> bool {
        matches!(self.kind, Kind::Step | Kind::Trigger | Kind::Note)
    }
    pub fn holds(&self, p: Pt) -> bool {
        let [x, y, w, h] = self.rect;
        p.0 >= x && p.0 <= x + w && p.1 >= y && p.1 <= y + h
    }
}

pub struct Scene {
    pub down: bool,
    pub cards: Vec<Card>,
    pub wires: Vec<Wire>,
    pub frames: Vec<(Section, Frame, usize)>,
    pub rects: Rects,
    /// Around every card: left, top, right, bottom.
    pub around: [f32; 4],
}

/// The signals an Emit or a Subflow step hands work to, by the drafts that are saved.
fn reach(n: &Value, catalog: &Value, own: &str) -> Option<(String, Vec<Reach>)> {
    let signals = list(catalog, "signals");
    let fixed = |key: &str| Some(text(&n["config"], key)).filter(|s| !s.is_empty() && !s.starts_with('='));
    match text(n, "type") {
        "emit" => {
            let event = fixed("event")?;
            let heard = list(&catalog["listeners"], event)
                .iter()
                .map(|l| {
                    let how = match text(l, "kind") {
                        "trigger" => "starts",
                        "wait" => "resumes",
                        _ => "interrupts",
                    };
                    let slug = text(l, "slug");
                    Reach { id: signals.iter().find(|s| s["slug"] == slug).map(|s| text(s, "id").into()), name: text(l, "name").into(), how: if text(l, "detail").is_empty() { how.into() } else { format!("{how} \u{b7} {}", text(l, "detail")) }, own: slug == own }
                })
                .collect();
            Some((format!("Who hears {event}"), heard))
        }
        "subflow" => {
            let named = fixed("signal")?;
            let to = signals.iter().find(|s| s["slug"] == named).or_else(|| signals.iter().find(|s| s["id"] == named));
            let slug = to.map_or(named, |s| text(s, "slug"));
            Some(("Runs workflow".into(), vec![Reach { id: to.map(|s| text(s, "id").into()), name: to.map_or(named, |s| text(s, "name")).into(), how: if to.is_some() { "as a subflow" } else { "not found" }.into(), own: slug == own }]))
        }
        _ => None,
    }
}

impl Scene {
    pub fn new(def: &Value, types: &Types, activity: Option<&Activity>, catalog: &Value, slug: &str) -> Self {
        let down = model::down(def);
        let rects = wires::rects(def, types);
        let place = |id: &str| rects.get(id).copied().unwrap_or([0., 0., meta::NODE_W, 60.]);
        let sections = structure::sections(def);
        let entry = if meta::trigger_ties(def).is_empty() { model::entry_of(def) } else { None };
        let mut cards: Vec<Card> = Vec::new();
        for t in list(def, "triggers") {
            let id = trigger_card(text(t, "id"));
            let glyph = meta::trigger_kind(t).map_or(i!("clock"), |k| k.glyph);
            let mut card = Card::new(id.clone(), Kind::Trigger, place(&id), "trigger", glyph, "Trigger");
            let said = readable::trigger(t);
            let raw = meta::trigger_summary(t);
            card.head(meta::trigger_label(t), said.as_deref().unwrap_or(&raw), said.is_some(), TEXT_W);
            card.raw = said.is_some().then_some(raw);
            card.notes = Words::new(&meta::trigger_description(t), Face::Desc, TEXT_W, meta::MAX_LINES);
            card.own_notes = !text(t, "notes").trim().is_empty();
            card.ways_out = vec![("out".into(), meta::trigger_anchor(t, down))];
            card.fires = matches!(text(t, "type"), "schedule" | "poll");
            cards.push(card);
        }
        let when = |v: &Value| {
            let when = Some(text(v, "when")).filter(|w| !w.is_empty())?;
            let said = readable::expr(when);
            let face = if said.is_some() { Face::Desc } else { Face::Mono };
            Some((Words::new(said.as_deref().unwrap_or(when), face, meta::EVENT_TEXT_W - 46., usize::MAX), said.is_some(), meta::when_height(when)))
        };
        let how = |words: &str| Words::new(words, Face::Prose, meta::EVENT_TEXT_W, usize::MAX);
        for v in list(def, "interrupts") {
            let id = interrupt_card(text(v, "id"));
            let goes = v["action"] == "goto";
            let name = meta::goto_name(def, v);
            let mut card = Card::new(id.clone(), Kind::Interrupt, place(&id), "interrupt", if goes { i!("corner-down-right") } else { i!("ban") }, "Interrupt");
            card.head(meta::interrupt_title(v, name.as_deref()), meta::event_or_none(v), false, meta::EVENT_TEXT_W);
            card.when = when(v);
            card.how = how(&meta::interrupt_how(v, name.as_deref()));
            cards.push(card);
        }
        for h in list(def, "on") {
            let id = handler_card(text(h, "id"));
            let mut card = Card::new(id.clone(), Kind::Handler, place(&id), "handler", i!("zap"), "Handler");
            card.head(meta::handler_title(h), meta::event_or_none(h), false, meta::EVENT_TEXT_W);
            card.when = when(h);
            card.how = how(&meta::handler_how(h));
            card.rows = list(h, "steps")
                .iter()
                .map(|s| {
                    let info = types.of(s);
                    let (name, what) = (meta::name_of(s, info), meta::step_summary(s, info));
                    Row {
                        glyph: meta::glyph(info),
                        cat: info.map_or("", |i| text(i, "category")).into(),
                        height: meta::event_step_height(&name, &what),
                        name: Words::new(&name, Face::Desc, meta::EVENT_STEP_TEXT_W, usize::MAX),
                        what: Words::new(&what, Face::Mono, meta::EVENT_STEP_TEXT_W, usize::MAX),
                    }
                })
                .collect();
            cards.push(card);
        }
        for n in nodes(def) {
            let (id, info) = (text(n, "id"), types.of(n));
            let cat = info.map_or("", |i| text(i, "category"));
            if n["type"] == "note" {
                let mut card = Card::new(id.into(), Kind::Note, place(id), cat, meta::glyph(info), "Note");
                let words = Some(text(&n["config"], "text")).filter(|t| !t.is_empty()).unwrap_or("Note");
                card.notes = Words::new(words, Face::Desc, TEXT_W, 4);
                card.way_in = None;
                cards.push(card);
                continue;
            }
            let mut card = Card::new(id.into(), Kind::Step, place(id), cat, meta::glyph(info), &meta::kind_of(n, info));
            let prose = readable::step(n, info).is_some();
            card.head(meta::name_of(n, info), &meta::summary(n, info).unwrap_or_else(|| meta::kind_of(n, info)), prose, TEXT_W);
            card.raw = if prose { meta::raw_summary(n, info) } else { None };
            card.notes = Words::new(text(n, "notes"), Face::Desc, TEXT_W, meta::MAX_LINES);
            card.own_notes = true;
            card.rules = meta::rule_rows(n);
            card.facts = meta::facts(n, info);
            card.ports = meta::ports(n, info);
            card.strip = (!meta::single(&card.ports) && !card.ports.is_empty()).then(|| meta::step_head(n, info) + meta::body_height(n, info));
            let anchors = meta::anchors(n, info, down);
            card.way_in = Some(anchors.input);
            card.ways_out = anchors.outputs;
            card.section = n["section"].as_str().and_then(|s| sections.iter().find(|x| x.id == s)).map(|s| (s.title.clone(), s.paint.clone()));
            card.start = entry.as_deref() == Some(id);
            card.reach = reach(n, catalog, slug);
            cards.push(card);
        }
        let around = cards.iter().fold([f32::INFINITY, f32::INFINITY, f32::NEG_INFINITY, f32::NEG_INFINITY], |a, c| {
            let [x, y, w, h] = c.rect;
            [a[0].min(x), a[1].min(y), a[2].max(x + w), a[3].max(y + h)]
        });
        let frames = structure::frames(def, |n| model::spot(n).and_then(|_| rects.get(text(n, "id")).copied()));
        Self { down, wires: wires::wires(def, types, &rects, activity), cards, frames, rects, around: if around[0].is_finite() { around } else { [0.; 4] } }
    }

    pub fn card(&self, id: &str) -> Option<&Card> {
        self.cards.iter().find(|c| c.id == id)
    }
    /// The card under a point. One drawn later lies over one drawn before it.
    pub fn at(&self, p: Pt) -> Option<&Card> {
        self.cards.iter().rev().find(|c| c.holds(p))
    }
    /// The way out of a card that is within reach of a point.
    pub fn way_out(&self, p: Pt, reach: f32) -> Option<(&Card, &str)> {
        let near = |c: &Card, h: Pt| (c.rect[0] + h.0 - p.0).hypot(c.rect[1] + h.1 - p.1);
        let all = self.cards.iter().filter(|c| c.flows()).flat_map(|c| c.ways_out.iter().map(move |(id, h)| (near(c, *h), c, id.as_str())));
        all.filter(|(d, ..)| *d <= reach).min_by(|a, b| a.0.total_cmp(&b.0)).map(|(_, c, id)| (c, id))
    }
    /// The step whose way in is nearest to a point, within reach of it.
    pub fn way_in(&self, p: Pt, reach: f32) -> Option<(&Card, f32)> {
        let all = self.cards.iter().filter_map(|c| c.way_in.map(|h| (c, (c.rect[0] + h.0 - p.0).hypot(c.rect[1] + h.1 - p.1))));
        all.filter(|(_, d)| *d <= reach).min_by(|a, b| a.1.total_cmp(&b.1))
    }
    pub fn wire_at(&self, p: Pt, reach: f32) -> Option<&Wire> {
        let all = self.wires.iter().filter(|w| w.kind != wires::Kind::Handler).map(|w| (wires::distance(&w.points, p), w));
        all.filter(|(d, _)| *d <= reach).min_by(|a, b| a.0.total_cmp(&b.0)).map(|(_, w)| w)
    }
    /// Around some of the cards.
    pub fn around(&self, ids: &[String]) -> Option<[f32; 4]> {
        ids.iter().filter_map(|id| self.rects.get(id)).map(|[x, y, w, h]| [*x, *y, x + w, y + h]).reduce(|a, b| [a[0].min(b[0]), a[1].min(b[1]), a[2].max(b[2]), a[3].max(b[3])])
    }
    /// The order cards are read in: along the flow, then across it.
    pub fn reading(&self) -> std::collections::HashMap<String, usize> {
        let key = |c: &Card| if self.down { (c.rect[1], c.rect[0]) } else { (c.rect[0], c.rect[1]) };
        let mut all: Vec<&Card> = self.cards.iter().collect();
        all.sort_by(|a, b| key(a).0.total_cmp(&key(b).0).then(key(a).1.total_cmp(&key(b).1)));
        all.into_iter().enumerate().map(|(n, c)| (c.id.clone(), n)).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::builder::{layout, tests};
    use serde_json::json;

    fn scene(def: &Value) -> Scene {
        Scene::new(def, &tests::types(), None, &Value::Null, "here")
    }

    #[test]
    fn a_card_is_as_tall_as_what_is_drawn_in_it() {
        for (slug, t) in tests::templates().as_object().unwrap() {
            let def = layout::tidy(&t["definition"], &tests::types(), true);
            for c in scene(&def).cards.iter().filter(|c| c.kind == Kind::Step || c.kind == Kind::Trigger) {
                let more = |w: &Words| (w.lines.len() + w.whole.is_some() as usize) as f32;
                let mut h = 2. + meta::HEAD_PAD * 2. + meta::PILL_H + meta::PILL_GAP + c.title.lines.len() as f32 * meta::TITLE_LINE + meta::SUMMARY_GAP + more(&c.said) * meta::SUMMARY_LINE;
                if !c.notes.lines.is_empty() {
                    h += more(&c.notes) * meta::DESC_LINE + meta::DESC_PAD;
                }
                let rows = c.rules.0.len() + (c.rules.1 > 0) as usize;
                if rows > 0 {
                    h += 1. + meta::RULES_PAD * 2. + rows as f32 * meta::RULE_ROW;
                }
                if !c.facts.is_empty() {
                    h += meta::FACTS_H;
                }
                if c.strip.is_some() {
                    h += meta::strip_height(c.ports.len(), true);
                }
                assert!((h - c.rect[3]).abs() < 0.1, "{slug} {}: {h} drawn, {} kept", c.id, c.rect[3]);
            }
        }
    }

    #[test]
    fn a_press_finds_what_is_on_top() {
        let def = json!({
            "nodes": [{"id": "a", "type": "compute", "config": {}, "position": {"x": 0, "y": 0}}, {"id": "b", "type": "compute", "config": {}, "position": {"x": 100, "y": 10}}],
            "edges": [{"id": "ab", "source": "a", "target": "b"}], "triggers": []
        });
        let s = scene(&def);
        assert_eq!(s.at((150., 40.)).unwrap().id, "b");
        assert_eq!(s.at((50., 40.)).unwrap().id, "a");
        assert!(s.at((-20., -20.)).is_none());
        let out = s.card("a").unwrap().ways_out[0].1;
        assert_eq!(s.way_out((out.0 + 3., out.1), 8.).map(|(c, p)| (c.id.as_str(), p)), Some(("a", "out")));
        assert!(s.card("a").unwrap().start && !s.card("b").unwrap().start);
        assert_eq!(s.reading()["a"], 0);
    }

    #[test]
    fn a_step_that_sends_an_event_says_who_hears_it() {
        let catalog = json!({"signals": [{"id": "1", "slug": "other", "name": "Other"}], "listeners": {"done": [{"slug": "other", "name": "Other", "kind": "trigger", "detail": ""}, {"slug": "here", "name": "Here", "kind": "wait", "detail": "Hold on"}]}});
        let n = json!({"id": "e", "type": "emit", "config": {"event": "done"}});
        let (title, all) = reach(&n, &catalog, "here").unwrap();
        assert_eq!((title.as_str(), all.len(), all[0].id.as_deref(), all[1].how.as_str(), all[1].own), ("Who hears done", 2, Some("1"), "resumes \u{b7} Hold on", true));
        assert!(reach(&json!({"type": "emit", "config": {"event": "=x"}}), &catalog, "here").is_none());
        let n = json!({"type": "subflow", "config": {"signal": "gone"}});
        assert_eq!(reach(&n, &catalog, "here").unwrap().1[0].how, "not found");
    }
}
