//! The lines on the canvas: which there are, the way each goes, where its words stand, and how the
//! light of a run walks along them. Points are in flow units.

use super::{
    meta::{self, Anchors, NODE_W, Pt},
    model::{self, Types, list, node, nodes, port_key, port_of, text},
};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Kind {
    Step,
    Error,
    Trigger { implied: bool },
    Interrupt,
    /// A handler and a step it works with. No run travels it.
    Handler,
}

#[derive(Clone, Debug)]
pub struct Wire {
    pub id: String,
    pub source: String,
    pub target: String,
    pub kind: Kind,
    /// Its corners, start and end with them.
    pub points: Vec<Pt>,
    /// What the link is about, and what a person wrote on it.
    pub label: String,
    pub note: String,
    pub words_at: Pt,
    pub middle: Pt,
    /// Its place in the relay of a run's links, and how many there are.
    pub hop: Option<(usize, usize)>,
    pub traced: bool,
}

impl Wire {
    /// Whether it can be taken out from here.
    pub fn removable(&self) -> bool {
        matches!(self.kind, Kind::Step | Kind::Error | Kind::Trigger { implied: false })
    }
    /// Whether a person can say what it means.
    pub fn notable(&self) -> bool {
        matches!(self.kind, Kind::Step | Kind::Error)
    }
}

/// What a run, real or simulated, has been through.
#[derive(Clone, Default, Debug)]
pub struct Activity {
    pub current: Option<String>,
    pub visited: HashSet<String>,
    /// The ways out it took, as "step:port".
    pub taken: HashSet<String>,
}

/// Where each card is and how big, by its id.
pub type Rects = HashMap<String, [f32; 4]>;

pub fn rects(def: &Value, types: &Types) -> Rects {
    let down = model::down(def);
    let mut out = Rects::new();
    for n in nodes(def) {
        let (x, y) = model::spot(n).unwrap_or_default();
        out.insert(text(n, "id").into(), [x, y, NODE_W, meta::node_height(n, types.of(n), down)]);
    }
    let tall: HashMap<&str, f32> = list(def, "triggers").iter().map(|t| (text(t, "id"), meta::trigger_height(t))).collect();
    for (id, (x, y)) in meta::trigger_places(def) {
        let h = tall.get(id.as_str()).copied().unwrap_or(meta::TRIGGER_H);
        out.insert(model::trigger_card(&id), [x, y, NODE_W, h]);
    }
    let floating = meta::floating(def, types, false, &HashMap::new());
    let mut put = |card: String, h: f32| {
        if let Some((x, y)) = floating.get(&card) {
            out.insert(card, [*x, *y, meta::EVENT_W, h]);
        }
    };
    for i in list(def, "interrupts") {
        put(model::interrupt_card(text(i, "id")), meta::interrupt_height(i, meta::goto_name(def, i).as_deref()));
    }
    for h in list(def, "on") {
        put(model::handler_card(text(h, "id")), meta::handler_height(h, types));
    }
    out
}

/// Which way a line leaves a card, or comes to one.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Side {
    Left,
    Right,
    Top,
    Bottom,
}

impl Side {
    fn way(self) -> Pt {
        match self {
            Side::Left => (-1., 0.),
            Side::Right => (1., 0.),
            Side::Top => (0., -1.),
            Side::Bottom => (0., 1.),
        }
    }
}

/// A line at right angles between two handles, for ends that no layout has joined.
pub fn stepped(a: Pt, from: Side, b: Pt, to: Side, offset: f32) -> Vec<Pt> {
    let (da, db) = (from.way(), to.way());
    let (p, q) = ((a.0 + da.0 * offset, a.1 + da.1 * offset), (b.0 + db.0 * offset, b.1 + db.1 * offset));
    let level = matches!(from, Side::Left | Side::Right);
    let on = |v: Pt| if level { v.0 } else { v.1 };
    let off = |v: Pt| if level { v.1 } else { v.0 };
    let way = if on(p) < on(q) { 1. } else { -1. };
    let middle: Vec<Pt> = if on(da) * on(db) == -1. {
        let c = if level { (a.0 + (b.0 - a.0) / 2., (p.1 + q.1) / 2.) } else { ((p.0 + q.0) / 2., a.1 + (b.1 - a.1) / 2.) };
        let upright = vec![(c.0, p.1), (c.0, q.1)];
        let flat = vec![(p.0, c.1), (q.0, c.1)];
        if (on(da) == way) == level { upright } else { flat }
    } else {
        let source_target = vec![(p.0, q.1)];
        let target_source = vec![(q.0, p.1)];
        let straight = if level == (on(da) == way) { target_source.clone() } else { source_target.clone() };
        let same = on(da) == off(db);
        let (more, less) = (off(p) > off(q), off(p) < off(q));
        let flip = from != to && if on(da) == 1. { (!same && more) || (same && less) } else { (!same && less) || (same && more) };
        if !flip { straight } else if level { source_target } else { target_source }
    };
    let mut out = vec![a, p];
    out.extend(middle);
    out.extend([q, b]);
    out.dedup_by(|x, y| (x.0 - y.0).abs() < 0.01 && (x.1 - y.1).abs() < 0.01);
    out
}

fn length(a: Pt, b: Pt) -> f32 {
    (b.0 - a.0).hypot(b.1 - a.1)
}

/// The point this far along a line, and its whole length.
pub fn along(points: &[Pt], at: f32) -> Pt {
    let mut left = at;
    for p in points.windows(2) {
        let l = length(p[0], p[1]);
        if left <= l && l > 0. {
            let t = left / l;
            return (p[0].0 + (p[1].0 - p[0].0) * t, p[0].1 + (p[1].1 - p[0].1) * t);
        }
        left -= l;
    }
    points.last().copied().unwrap_or_default()
}

pub fn long(points: &[Pt]) -> f32 {
    points.windows(2).map(|p| length(p[0], p[1])).sum()
}

/// The piece of a line between two distances along it.
pub fn piece(points: &[Pt], from: f32, to: f32) -> Vec<Pt> {
    let mut out = vec![along(points, from)];
    let mut at = 0.;
    for p in points.windows(2) {
        at += length(p[0], p[1]);
        if at > from && at < to {
            out.push(p[1]);
        }
    }
    out.push(along(points, to));
    out
}

/// How far a point is from a line.
pub fn distance(points: &[Pt], p: Pt) -> f32 {
    points
        .windows(2)
        .map(|s| {
            let (a, b) = (s[0], s[1]);
            let l = length(a, b).max(0.001);
            let t = (((p.0 - a.0) * (b.0 - a.0) + (p.1 - a.1) * (b.1 - a.1)) / (l * l)).clamp(0., 1.);
            length(p, (a.0 + (b.0 - a.0) * t, a.1 + (b.1 - a.1) * t))
        })
        .fold(f32::INFINITY, f32::min)
}

/// Put every line's words on its own way without covering another's: each slides along the parts
/// that cross the flow to the first free place, and those with the least room are placed first.
fn place_words(wires: &mut [Wire], routed: &[bool], down: bool) {
    const GAP: f32 = 4.;
    struct Words {
        at: usize,
        size: (f32, f32),
        spots: Vec<Pt>,
    }
    let mut all: Vec<Words> = Vec::new();
    for (n, w) in wires.iter().enumerate().filter(|(n, w)| routed[*n] && !(w.label.is_empty() && w.note.is_empty())) {
        let across: Vec<(Pt, Pt)> = w.points.windows(2).map(|p| (p[0], p[1])).filter(|(a, b)| if down { (b.0 - a.0).abs() > 1. } else { (b.1 - a.1).abs() > 1. }).collect();
        let parts = if across.is_empty() { w.points.windows(2).map(|p| (p[0], p[1])).collect() } else { across };
        let spots = parts
            .into_iter()
            .flat_map(|(a, b)| {
                let steps = (length(a, b) / 6.).floor().max(1.) as usize;
                (0..=steps).map(move |k| (a.0 + (b.0 - a.0) * k as f32 / steps as f32, a.1 + (b.1 - a.1) * k as f32 / steps as f32))
            })
            .collect();
        let letters = [&w.label, &w.note].iter().filter(|s| !s.is_empty()).map(|s| s.chars().count()).sum::<usize>() + (!w.label.is_empty() && !w.note.is_empty()) as usize;
        all.push(Words { at: n, size: (letters as f32 * 6.6 + 20., 22.), spots });
    }
    all.sort_by_key(|w| w.spots.len());
    let mut taken: Vec<[f32; 4]> = Vec::new();
    for w in all {
        let rect = |p: Pt| [p.0 - w.size.0 / 2. - GAP, p.1 - w.size.1 / 2. - GAP, p.0 + w.size.0 / 2. + GAP, p.1 + w.size.1 / 2. + GAP];
        let hits = |p: Pt| {
            let r = rect(p);
            taken.iter().filter(|q| r[0] < q[2] && r[2] > q[0] && r[1] < q[3] && r[3] > q[1]).count()
        };
        let Some(best) = w.spots.iter().copied().find(|p| hits(*p) == 0).or_else(|| w.spots.iter().copied().min_by_key(|p| hits(*p))) else { continue };
        taken.push(rect(best));
        wires[w.at].words_at = best;
    }
}

/// Every line of a signal.
pub fn wires(def: &Value, types: &Types, rects: &Rects, activity: Option<&Activity>) -> Vec<Wire> {
    let down = model::down(def);
    let anchors: HashMap<&str, Anchors> = nodes(def).iter().map(|n| (text(n, "id"), meta::anchors(n, types.of(n), down))).collect();
    let (ties, jumps, relations) = (meta::trigger_ties(def), meta::interrupt_ties(def), meta::handler_ties(def));
    let mut lanes: HashMap<&str, usize> = HashMap::new();
    for to in list(def, "edges").iter().map(|e| text(e, "target")).chain(ties.iter().chain(&jumps).map(|t| t.target.as_str())) {
        *lanes.entry(to).or_default() += 1;
    }
    let taken = |a: &Activity, source: &str, port: &str, target: &str| a.taken.contains(&port_key(source, port)) && a.visited.contains(target);
    // The light goes from the trigger to where the run is, a link at a time by how far along it is.
    let mut depth: HashMap<String, usize> = activity.into_iter().flat_map(|a| ties.iter().filter(|t| a.visited.contains(&t.target)).map(|t| (t.target.clone(), 0))).collect();
    let entries: HashSet<String> = depth.keys().cloned().collect();
    if let Some(a) = activity {
        let mut front: Vec<String> = entries.iter().cloned().collect();
        while !front.is_empty() {
            let mut next = Vec::new();
            for e in list(def, "edges").iter().filter(|e| front.iter().any(|f| e["source"] == **f) && taken(a, text(e, "source"), port_of(e), text(e, "target"))) {
                let to = text(e, "target");
                if !depth.contains_key(to) {
                    depth.insert(to.into(), depth[text(e, "source")] + 1);
                    next.push(to.to_string());
                }
            }
            front = next;
        }
    }
    let hops = depth.values().max().copied().unwrap_or(0) + 2;
    let mut seen: HashMap<String, usize> = HashMap::new();
    let mut out: Vec<Wire> = Vec::new();
    let mut routed: Vec<bool> = Vec::new();
    let mut draw = |id: &str, source: &str, port: &str, target: &str, kind: Kind, route: Vec<Pt>, seen: &mut HashMap<String, usize>| -> Option<Wire> {
        let (from, to) = (rects.get(source)?, rects.get(target)?);
        let exit = match anchors.get(source) {
            Some(a) => a.out(port)?,
            // An event's card gives its line from the middle of its foot.
            None if matches!(kind, Kind::Trigger { .. }) => {
                let t = model::trigger_of(source).and_then(|id| list(def, "triggers").iter().find(|t| t["id"] == id))?;
                meta::trigger_anchor(t, down)
            }
            None => (from[2] / 2., from[3] - meta::BORDER + meta::HANDLE / 2.),
        };
        let side = if matches!(kind, Kind::Interrupt | Kind::Handler) || down { Side::Bottom } else { Side::Right };
        let input = anchors.get(target).map(|a| a.input)?;
        let (a, b) = ((from[0] + exit.0, from[1] + exit.1), (to[0] + input.0, to[1] + input.1));
        // A handler's line does not enter the step, so it takes no lane of it.
        let (lane, count) = if kind == Kind::Handler {
            (0, 1)
        } else {
            let lane = seen.entry(target.into()).or_default();
            *lane += 1;
            (*lane - 1, lanes.get(target).copied().unwrap_or(1))
        };
        let near = |p: &Pt, q: Pt| (p.0 - q.0).abs() < 2. && (p.1 - q.1).abs() < 2.;
        let fits = route.len() >= 2 && near(&route[0], a) && meta::input_fits(b, route[route.len() - 1], down);
        routed.push(fits);
        let shift = meta::input_offsets(count, down).get(lane).copied().unwrap_or(0.);
        let end = if down { (b.0 + shift, b.1) } else { (b.0, b.1 + shift) };
        let points = if fits { route } else { stepped(a, side, end, if down { Side::Top } else { Side::Left }, 18. + (lane % 6) as f32 * 10.) };
        let middle = along(&points, long(&points) / 2.);
        let words_at = if fits { middle } else if down { (end.0, (a.1 + b.1) / 2.) } else { ((a.0 + b.0) / 2., end.1) };
        Some(Wire { id: id.into(), source: source.into(), target: target.into(), kind, points, label: String::new(), note: String::new(), words_at, middle, hop: None, traced: false })
    };
    for t in &ties {
        let wire = draw(&t.id, &t.source, "out", &t.target, Kind::Trigger { implied: !t.explicit }, t.route.clone(), &mut seen);
        out.extend(wire.map(|w| {
            let on = entries.contains(&w.target);
            Wire { traced: on, hop: on.then_some((0, hops)), ..w }
        }));
    }
    for t in &jumps {
        out.extend(draw(&t.id, &t.source, "out", &t.target, Kind::Interrupt, Vec::new(), &mut seen));
    }
    for t in &relations {
        out.extend(draw(&t.id, &t.source, "out", &t.target, Kind::Handler, Vec::new(), &mut seen).map(|w| Wire { label: t.label.clone(), ..w }));
    }
    for e in list(def, "edges") {
        let (source, port, target) = (text(e, "source"), port_of(e), text(e, "target"));
        let plain = node(def, source).is_some_and(|n| meta::single(&meta::ports(n, types.of(n))));
        let kind = if port == "error" { Kind::Error } else { Kind::Step };
        let traced = activity.is_some_and(|a| taken(a, source, port, target));
        let wire = draw(text(e, "id"), source, if plain { "out" } else { port }, target, kind, meta::route_of(e), &mut seen);
        // One off the path that was walked still has a light, only of its own.
        out.extend(wire.map(|w| Wire { note: text(e, "label").into(), traced, hop: traced.then(|| depth.get(source).map_or((0, 1), |d| (d + 1, hops))), ..w }));
    }
    place_words(&mut out, &routed, down);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_line_goes_out_the_way_its_handle_faces() {
        let r = |a, from, b, to| stepped(a, from, b, to, 20.);
        assert_eq!(r((0., 0.), Side::Right, (200., 100.), Side::Left), [(0., 0.), (20., 0.), (100., 0.), (100., 100.), (180., 100.), (200., 100.)]);
        // Behind it: out, over, and in from the other side.
        assert_eq!(r((200., 0.), Side::Right, (0., 100.), Side::Left), [(200., 0.), (220., 0.), (220., 50.), (-20., 50.), (-20., 100.), (0., 100.)]);
        assert_eq!(r((0., 0.), Side::Bottom, (100., 200.), Side::Top), [(0., 0.), (0., 20.), (0., 100.), (100., 100.), (100., 180.), (100., 200.)]);
        for (a, from, b, to) in [((0., 0.), Side::Bottom, (100., 200.), Side::Left), ((300., 0.), Side::Bottom, (100., 200.), Side::Left), ((0., 300.), Side::Bottom, (100., 200.), Side::Left)] {
            for p in r(a, from, b, to).windows(2) {
                assert!((p[0].0 - p[1].0).abs() < 0.01 || (p[0].1 - p[1].1).abs() < 0.01, "at right angles");
            }
        }
    }

    #[test]
    fn a_piece_of_a_line_turns_its_corners() {
        let l = [(0., 0.), (10., 0.), (10., 10.)];
        assert_eq!((long(&l), along(&l, 15.)), (20., (10., 5.)));
        assert_eq!(piece(&l, 5., 15.), [(5., 0.), (10., 0.), (10., 5.)]);
        assert!((distance(&l, (5., 3.)) - 3.).abs() < 0.01);
    }

    #[test]
    fn a_run_lights_its_links_one_after_another() {
        let types = super::super::tests::types();
        let def = json!({
            "nodes": [{"id": "a", "type": "compute", "config": {}, "position": {"x": 300, "y": 0}}, {"id": "b", "type": "compute", "config": {}, "position": {"x": 700, "y": 0}}, {"id": "c", "type": "end", "config": {}, "position": {"x": 700, "y": 300}}],
            "edges": [{"id": "ab", "source": "a", "target": "b", "label": "then"}, {"id": "bc", "source": "b", "target": "c"}],
            "triggers": [{"id": "t", "type": "manual", "position": {"x": 0, "y": 0}}]
        });
        let r = rects(&def, &types);
        let a = Activity { current: Some("b".into()), visited: ["a".to_string(), "b".to_string()].into(), taken: ["a:out".to_string()].into() };
        let w = wires(&def, &types, &r, Some(&a));
        assert_eq!(w.iter().map(|w| (w.id.as_str(), w.traced, w.hop)).collect::<Vec<_>>(), [("trigger-edge:t", true, Some((0, 3))), ("ab", true, Some((1, 3))), ("bc", false, None)]);
        assert_eq!((w[0].kind, w[1].note.as_str()), (Kind::Trigger { implied: true }, "then"));
        assert!(!w[0].removable() && w[1].removable() && !w[0].notable());
        assert!(wires(&def, &types, &r, None).iter().all(|w| !w.traced));
    }

    #[test]
    fn a_tidied_signal_is_drawn_by_the_ways_laid_out_for_it() {
        let types = super::super::tests::types();
        for (slug, t) in super::super::tests::templates().as_object().unwrap() {
            for down in [false, true] {
                let def = super::super::layout::tidy(&t["definition"], &types, down);
                let r = rects(&def, &types);
                for w in wires(&def, &types, &r, None).iter().filter(|w| w.notable()) {
                    let e = list(&def, "edges").iter().find(|e| e["id"] == *w.id).unwrap();
                    assert_eq!(w.points, meta::route_of(e), "{slug} {}", w.id);
                }
            }
        }
    }
}
