//! Puts a signal in order: cards in ranks along the flow, every line at right angles and round the
//! other cards. It goes through the same phases as the web client's layout, with its distances, so
//! a draft tidied in one reads the same in the other: turn loops round, rank by the shortest links,
//! order each rank to cross as little as can be, place, then route.
//!
//! Everything is worked out as if the flow went left to right; `along` is the flow's direction and
//! `across` is the other. Top to bottom is the same thing turned.

use super::{
    meta::{self, NODE_W, Pt},
    model::{self, Types, interrupt_card, list, nodes, port_of, text, trigger_card},
    simplex::{Arrow, solve},
};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// Distances: between ranks, between cards in one, between a line and a card, between two lines.
struct Space {
    rank: f32,
    card: f32,
    by_card: f32,
    line: f32,
}

const EDGE: f32 = 12.;

struct Card {
    id: String,
    /// Along and across the flow.
    size: (f32, f32),
    /// How far handles stand out before and after it.
    out: (f32, f32),
    /// Where lines leave, by port, from its corner.
    exits: Vec<(String, (f32, f32))>,
    /// Where the way in is, and how the lines into it spread.
    entry: (f32, f32),
    spread: bool,
    trigger: bool,
    band: Option<usize>,
}

struct Link {
    id: String,
    from: usize,
    to: usize,
    exit: (f32, f32),
    /// It goes against the flow.
    back: bool,
    /// Where it arrives, from the corner of the card it goes to.
    entry: (f32, f32),
}

/// One thing in a rank: a card, or a line on its way past.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Slot {
    Card(usize),
    Line(usize),
}

fn turned(p: Pt, down: bool) -> (f32, f32) {
    if down { (p.1, p.0) } else { p }
}

fn cards(def: &Value, types: &Types, down: bool) -> Vec<Card> {
    let turn = |w: f32, h: f32| if down { (h, w) } else { (w, h) };
    let bands: Vec<&str> = list(def, "sections").iter().map(|s| text(s, "id")).collect();
    let mut out = Vec::new();
    for t in list(def, "triggers") {
        let h = meta::trigger_height(t);
        out.push(Card { id: trigger_card(text(t, "id")), size: turn(NODE_W, h), out: (0., 3.5), exits: vec![("out".into(), turned(meta::trigger_anchor(t, down), down))], entry: (0., 0.), spread: false, trigger: true, band: None });
    }
    for tie in meta::interrupt_ties(def) {
        let Some(i) = list(def, "interrupts").iter().find(|i| interrupt_card(text(i, "id")) == tie.source) else { continue };
        let h = meta::interrupt_height(i, meta::goto_name(def, i).as_deref());
        let exit = if down { (h, meta::EVENT_W / 2.) } else { (meta::EVENT_W, h / 2.) };
        out.push(Card { id: tie.source, size: turn(meta::EVENT_W, h), out: (0., 0.), exits: vec![("out".into(), exit)], entry: (0., 0.), spread: false, trigger: false, band: None });
    }
    for n in nodes(def) {
        let info = types.of(n);
        let size = turn(NODE_W, meta::node_height(n, info, down));
        let a = meta::anchors(n, info, down);
        let exits: Vec<_> = a.outputs.into_iter().map(|(id, p)| (id, turned(p, down))).collect();
        let past = exits.iter().map(|(_, p)| p.0 - size.0).fold(0., f32::max);
        out.push(Card { id: text(n, "id").into(), size, out: (0., past), exits, entry: turned(a.input, down), spread: true, trigger: false, band: n["section"].as_str().and_then(|s| bands.iter().position(|b| *b == s)) });
    }
    out
}

/// The links, those that go back marked, and where each arrives: every one at its own point.
fn links(def: &Value, types: &Types, cards: &mut [Card], down: bool) -> Vec<Link> {
    let place: HashMap<&str, usize> = cards.iter().enumerate().map(|(n, c)| (c.id.as_str(), n)).collect();
    let mut all: Vec<(String, usize, usize, String)> = Vec::new();
    for tie in meta::trigger_ties(def).into_iter().chain(meta::interrupt_ties(def)) {
        if let (Some(a), Some(b)) = (place.get(tie.source.as_str()), place.get(tie.target.as_str())) {
            all.push((tie.id, *a, *b, "out".into()));
        }
    }
    for e in list(def, "edges") {
        let (Some(a), Some(b)) = (place.get(text(e, "source")), place.get(text(e, "target"))) else { continue };
        let single = model::node(def, text(e, "source")).is_some_and(|n| meta::single(&meta::ports(n, types.of(n))));
        all.push((text(e, "id").into(), *a, *b, if single { "out".into() } else { port_of(e).into() }));
    }
    let back = returns(cards, &all);
    let mut out: Vec<Link> = all
        .into_iter()
        .zip(back)
        .filter_map(|((id, from, to, port), back)| {
            let exit = cards[from].exits.iter().find(|(p, _)| *p == port)?.1;
            Some(Link { id, from, to, exit, back, entry: (0., 0.) })
        })
        .collect();
    for (n, card) in cards.iter_mut().enumerate() {
        // Left to right the side of a card's head is short: what comes back enters from above.
        let above = |l: &Link| l.back && !down;
        let ahead: Vec<usize> = (0..out.len()).filter(|k| out[*k].to == n && !above(&out[*k])).collect();
        let over: Vec<usize> = (0..out.len()).filter(|k| out[*k].to == n && above(&out[*k])).collect();
        for (k, by) in ahead.iter().zip(meta::input_offsets(ahead.len(), down)) {
            out[*k].entry = (card.entry.0, card.entry.1 + by);
        }
        for (k, x) in over.iter().zip(meta::feedback_offsets(over.len())) {
            out[*k].entry = (x, 0.);
        }
        if card.spread && !ahead.is_empty() {
            card.out.0 = -card.entry.0;
        }
    }
    out
}

/// Links that go back: from a later section to an earlier one, then whatever closes a loop when
/// the steps are walked in the order they were written.
fn returns(cards: &[Card], all: &[(String, usize, usize, String)]) -> Vec<bool> {
    let mut back: Vec<bool> = all.iter().map(|(_, a, b, _)| matches!((cards[*a].band, cards[*b].band), (Some(a), Some(b)) if a > b)).collect();
    let mut state = vec![0u8; cards.len()];
    let entered: HashSet<usize> = all.iter().zip(&back).filter(|(_, b)| !**b).map(|((_, _, to, _), _)| *to).collect();
    let mut starts: Vec<usize> = (0..cards.len()).collect();
    starts.sort_by_key(|n| entered.contains(n));
    for start in starts {
        if state[start] != 0 {
            continue;
        }
        state[start] = 1;
        let mut stack = vec![(start, 0usize)];
        while let Some((n, k)) = stack.last_mut() {
            let found = (*k..all.len()).find(|k| all[*k].1 == *n && !back[*k]);
            let Some(next) = found else {
                state[*n] = 2;
                stack.pop();
                continue;
            };
            *k = next + 1;
            let to = all[next].2;
            match state[to] {
                0 => {
                    state[to] = 1;
                    stack.push((to, 0));
                }
                1 => back[next] = true,
                _ => {}
            }
        }
    }
    back
}

/// Which rank each card is in: triggers first, sections one after another, links short.
fn ranks(cards: &[Card], links: &[Link]) -> Vec<usize> {
    let n = cards.len();
    let mut arrows: Vec<Arrow> = links.iter().filter(|l| l.from != l.to).map(|l| if l.back { (l.to, l.from) } else { (l.from, l.to) }).map(|(from, to)| Arrow { from, to, least: 1., weight: 1. }).collect();
    let bands: Vec<Vec<usize>> = {
        let most = cards.iter().filter_map(|c| c.band).max().map_or(0, |m| m + 1);
        (0..most).map(|b| (0..n).filter(|i| cards[*i].band == Some(b)).collect()).filter(|b: &Vec<usize>| !b.is_empty()).collect()
    };
    for pair in bands.windows(2) {
        arrows.extend(pair[0].iter().flat_map(|a| pair[1].iter().map(|b| Arrow { from: *a, to: *b, least: 1., weight: 0. })));
    }
    // The triggers stand together at the front: one point they all hang from.
    let front = n;
    arrows.extend((0..n).filter(|i| cards[*i].trigger).map(|i| Arrow { from: front, to: i, least: 0., weight: 1000. }));
    arrows.extend((0..n).filter(|i| !cards[*i].trigger).map(|i| Arrow { from: front, to: i, least: 0., weight: 0. }));
    if !acyclic(n + 1, &arrows) {
        // Sections in an order the links cannot follow: the links win.
        arrows.retain(|a| a.weight > 0. || a.from == front);
    }
    let at = solve(n + 1, &arrows);
    let mut rank: Vec<usize> = (0..n).map(|i| (at[i] - at[front]).round().max(0.) as usize).collect();
    // No rank is left empty.
    let mut used: Vec<usize> = rank.clone();
    used.sort();
    used.dedup();
    rank.iter_mut().for_each(|r| *r = used.iter().position(|u| u == r).unwrap_or(0));
    rank
}

fn acyclic(n: usize, arrows: &[Arrow]) -> bool {
    let mut entering = vec![0; n];
    arrows.iter().for_each(|a| entering[a.to] += 1);
    let mut ready: Vec<usize> = (0..n).filter(|i| entering[*i] == 0).collect();
    let mut seen = 0;
    while let Some(at) = ready.pop() {
        seen += 1;
        for a in arrows.iter().filter(|a| a.from == at) {
            entering[a.to] -= 1;
            if entering[a.to] == 0 {
                ready.push(a.to);
            }
        }
    }
    seen == n
}

/// One piece of a line between two neighbours: from a slot and a place on it, to another.
#[derive(Clone, Copy, Debug)]
struct Hop {
    link: usize,
    /// The gap it crosses: gap `g` is before rank `g`.
    gap: usize,
    a: (Slot, f32),
    b: (Slot, f32),
    /// Which side of the gap each end is on: before it, or after.
    sides: (bool, bool),
}

struct Graph {
    ranks: Vec<Vec<Slot>>,
    /// Which link each line slot belongs to.
    lines: Vec<usize>,
    hops: Vec<Hop>,
    /// The rows above each card for what comes back into it, the link each is for, top first.
    hats: Vec<Vec<usize>>,
}

fn graph(cards: &[Card], links: &[Link], rank: &[usize], down: bool) -> Graph {
    let depth = rank.iter().max().map_or(0, |m| m + 1);
    let mut g = Graph { ranks: vec![Vec::new(); depth], lines: Vec::new(), hops: Vec::new(), hats: vec![Vec::new(); cards.len()] };
    for (i, r) in rank.iter().enumerate() {
        g.ranks[*r].push(Slot::Card(i));
    }
    for (k, l) in links.iter().enumerate().filter(|(_, l)| l.from != l.to) {
        let (from, to) = (rank[l.from], rank[l.to]);
        let mut past = |r: usize| {
            let slot = Slot::Line(g.lines.len());
            g.lines.push(k);
            g.ranks[r].push(slot);
            slot
        };
        let start = (Slot::Card(l.from), l.exit.1);
        let end = (Slot::Card(l.to), l.entry.1);
        if !l.back {
            let mut at = start;
            for r in from + 1..to {
                let next = (past(r), 0.);
                g.hops.push(Hop { link: k, gap: r, a: at, b: next, sides: (true, false) });
                at = next;
            }
            g.hops.push(Hop { link: k, gap: to, a: at, b: end, sides: (true, false) });
            continue;
        }
        // Out of the far side, round, and back through every rank on the way.
        let last = if down { to } else { to + 1 };
        let mut at = start;
        let mut sides = (true, true);
        for r in (last..=from).rev() {
            let next = (past(r), 0.);
            g.hops.push(Hop { link: k, gap: r + 1, a: at, b: next, sides });
            sides = (false, true);
            at = next;
        }
        if down {
            g.hops.push(Hop { link: k, gap: to, a: at, b: end, sides: (false, false) });
        } else {
            g.hops.push(Hop { link: k, gap: to + 1, a: at, b: (Slot::Card(l.to), 0.), sides });
            g.hats[l.to].push(k);
        }
    }
    // The one that lands furthest along runs lowest, so none crosses another on its way down.
    g.hats.iter_mut().for_each(|h| h.sort_by(|a, b| links[*a].entry.0.total_cmp(&links[*b].entry.0)));
    g
}

fn key(s: Slot) -> (bool, usize) {
    match s {
        Slot::Card(i) => (true, i),
        Slot::Line(i) => (false, i),
    }
}

fn part(s: Slot, off: f32, cards: &[Card]) -> f32 {
    match s {
        Slot::Card(i) => (off / cards[i].size.1.max(1.)).clamp(0., 1.) * 0.9,
        Slot::Line(_) => 0.45,
    }
}

/// The same graph by number, to order its ranks with: who is across each gap from whom, and where on them.
struct Table {
    ranks: Vec<Vec<usize>>,
    /// The neighbours before each slot, and after it.
    near: [Vec<Vec<(usize, f32)>>; 2],
    /// The lines over each gap: the slot before it and the one after, each with where on it.
    gaps: Vec<Vec<[(usize, f32); 2]>>,
    /// The lines that turn round in a gap: both ends before it, or both after.
    turns: Vec<[Vec<[(usize, f32); 2]>; 2]>,
}

impl Table {
    fn new(g: &Graph, cards: &[Card]) -> Self {
        let number = |s: Slot| match s {
            Slot::Card(i) => i,
            Slot::Line(i) => cards.len() + i,
        };
        let count = cards.len() + g.lines.len();
        let mut out = Self { ranks: g.ranks.iter().map(|r| r.iter().map(|s| number(*s)).collect()).collect(), near: [vec![Vec::new(); count], vec![Vec::new(); count]], gaps: vec![Vec::new(); g.ranks.len() + 1], turns: vec![Default::default(); g.ranks.len() + 1] };
        for h in &g.hops {
            let end = |(s, off): (Slot, f32)| {
                // What comes back into a card runs over it, each on its own row.
                let row = match s {
                    Slot::Card(i) => g.hats[i].iter().position(|k| *k == h.link),
                    Slot::Line(_) => None,
                };
                (number(s), row.map_or_else(|| part(s, off, cards), |n| n as f32 * 0.01 - 0.4))
            };
            if h.sides.0 == h.sides.1 {
                out.turns[h.gap][!h.sides.0 as usize].push([end(h.a), end(h.b)]);
                continue;
            }
            let (a, b) = if h.sides.0 { (end(h.a), end(h.b)) } else { (end(h.b), end(h.a)) };
            out.near[1][a.0].push(b);
            out.near[0][b.0].push(a);
            out.gaps[h.gap].push([a, b]);
        }
        out
    }
    fn at(&self, order: &[Vec<usize>]) -> Vec<f32> {
        let mut place = vec![0.; self.near[0].len()];
        order.iter().for_each(|r| r.iter().enumerate().for_each(|(n, s)| place[*s] = n as f32));
        place
    }
    /// How many times the lines over a gap cross.
    fn over(&self, gap: usize, place: &[f32]) -> usize {
        let lines: Vec<(f32, f32)> = self.gaps[gap].iter().map(|[a, b]| (place[a.0] + a.1, place[b.0] + b.1)).collect();
        let mut count: usize = lines.iter().enumerate().map(|(i, x)| lines[i + 1..].iter().filter(|y| (x.0 - y.0) * (x.1 - y.1) < 0.).count()).sum();
        for (side, turns) in self.turns[gap].iter().enumerate() {
            let turns: Vec<(f32, f32)> = turns.iter().map(|[a, b]| (place[a.0] + a.1, place[b.0] + b.1)).map(|(a, b)| (a.min(b), a.max(b))).collect();
            for (i, t) in turns.iter().enumerate() {
                count += lines.iter().map(|l| if side == 0 { l.0 } else { l.1 }).filter(|x| *x > t.0 && *x < t.1).count();
                count += turns[i + 1..].iter().filter(|u| (t.0 < u.0 && u.0 < t.1 && t.1 < u.1) || (u.0 < t.0 && t.0 < u.1 && u.1 < t.1)).count();
            }
        }
        count
    }
    fn crossings(&self, place: &[f32]) -> usize {
        (0..self.gaps.len()).map(|g| self.over(g, place)).sum()
    }
    /// Put a rank in the order of the middles of its neighbours on one side.
    fn sort(&self, rank: &mut [usize], side: usize, place: &mut [f32]) {
        // One with no neighbours that way stays by the one it is after.
        let mut last = -1.;
        let mut keyed: Vec<(f32, usize)> = rank
            .iter()
            .map(|s| {
                let near = &self.near[side][*s];
                if !near.is_empty() {
                    last = near.iter().map(|(n, off)| place[*n] + off).sum::<f32>() / near.len() as f32;
                }
                (last, *s)
            })
            .collect();
        keyed.sort_by(|a, b| a.0.total_cmp(&b.0));
        for (n, (_, s)) in keyed.into_iter().enumerate() {
            rank[n] = s;
            place[s] = n as f32;
        }
    }
    /// Swap two neighbours wherever that crosses less, until nothing does.
    fn swap(&self, order: &mut [Vec<usize>], place: &mut [f32]) {
        for _ in 0..8 {
            let mut moved = false;
            for (r, rank) in order.iter_mut().enumerate() {
                let both = |place: &[f32]| self.over(r, place) + self.over(r + 1, place);
                let mut now = both(place);
                for i in 1..rank.len() {
                    let turn = |rank: &mut Vec<usize>, place: &mut [f32]| {
                        rank.swap(i - 1, i);
                        (place[rank[i - 1]], place[rank[i]]) = (i as f32 - 1., i as f32);
                    };
                    turn(rank, place);
                    let then = both(place);
                    if then < now {
                        (now, moved) = (then, true);
                    } else {
                        turn(rank, place);
                    }
                }
            }
            if !moved {
                break;
            }
        }
    }
    /// Back and forth by where each one's neighbours are, from one order, to the best that gives.
    fn settle(&self, mut order: Vec<Vec<usize>>, mut forward: bool) -> (usize, Vec<Vec<usize>>) {
        let mut place = self.at(&order);
        let mut best = (usize::MAX, Vec::new());
        let mut tired = 0;
        while tired < 5 && best.0 > 0 {
            let depth = order.len();
            for at in 0..depth {
                let at = if forward { at } else { depth - 1 - at };
                self.sort(&mut order[at], !forward as usize, &mut place);
            }
            forward = !forward;
            let (mut tried, mut spots) = (order.clone(), place.clone());
            self.swap(&mut tried, &mut spots);
            let now = self.crossings(&spots);
            tired += 1;
            if now < best.0 {
                (best, tired) = ((now, tried), 0);
            }
        }
        best
    }
}

/// Order every rank: first as written, then from shuffled starts, keeping the one that crosses least.
fn arrange(g: &Graph, cards: &[Card]) -> Vec<Vec<Slot>> {
    let table = Table::new(g, cards);
    let mut best = table.settle(table.ranks.clone(), true);
    // The same shuffles every time, so a signal tidied twice stays where it is.
    let mut seed = 0x2545_f491_u32;
    let mut next = |below: usize| {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        seed as usize % below
    };
    for start in 0..STARTS {
        if best.0 == 0 {
            break;
        }
        let mut order = table.ranks.clone();
        for rank in &mut order {
            for i in (1..rank.len()).rev() {
                rank.swap(i, next(i + 1));
            }
        }
        let found = table.settle(order, start % 2 == 0);
        if found.0 < best.0 {
            best = found;
        }
    }
    best.1.into_iter().map(|r| r.into_iter().map(|s| if s < cards.len() { Slot::Card(s) } else { Slot::Line(s - cards.len()) }).collect()).collect()
}

/// How many shuffled starts are tried.
const STARTS: usize = 40;

/// Where across the flow each slot is, with as many lines straight as can be.
fn place_across(g: &Graph, order: &[Vec<Slot>], cards: &[Card], links: &[Link], s: &Space) -> HashMap<(bool, usize), f32> {
    let index: HashMap<(bool, usize), usize> = order.iter().flatten().enumerate().map(|(n, s)| (key(*s), n)).collect();
    let hat = |i: usize| g.hats[i].len();
    // The rows over a card belong to it: the lowest a line's distance above, the rest over that.
    let over = |i: usize| if hat(i) == 0 { 0. } else { s.by_card + (hat(i) - 1) as f32 * s.line };
    let top = |x: Slot| match x {
        Slot::Card(i) => over(i),
        Slot::Line(_) => 0.,
    };
    let tall = |x: Slot| match x {
        Slot::Card(i) => cards[i].size.1,
        Slot::Line(_) => 0.,
    };
    let mut arrows = Vec::new();
    for rank in order {
        for pair in rank.windows(2) {
            let line_below = matches!(pair[1], Slot::Line(_)) || matches!(pair[1], Slot::Card(i) if hat(i) > 0);
            let gap = match (pair[0], line_below) {
                (Slot::Card(_), false) => s.card,
                (Slot::Line(_), true) => s.line,
                _ => s.by_card,
            };
            arrows.push(Arrow { from: index[&key(pair[0])], to: index[&key(pair[1])], least: tall(pair[0]) + gap + top(pair[1]), weight: 0. });
        }
    }
    let mut count = index.len();
    for h in &g.hops {
        let line = |x: Slot| matches!(x, Slot::Line(_));
        let weight = match (line(h.a.0), line(h.b.0)) {
            (true, true) => 8.,
            (false, false) => 1.,
            _ => 2.,
        };
        // Round the end of a card and back is a turn whatever is done: only keep it near.
        let weight = if h.sides.0 == h.sides.1 { 0.5 } else { weight };
        let off = |(x, off): (Slot, f32), other: Slot| match x {
            Slot::Card(i) if links[h.link].back && links[h.link].to == i && h.gap > 0 && !matches!(other, Slot::Card(_)) && g.hats[i].contains(&h.link) => hat_row(g, i, h.link, s),
            _ => off,
        };
        let (pa, pb) = (off(h.a, h.b.0), off(h.b, h.a.0));
        let (a, b) = (index[&key(h.a.0)], index[&key(h.b.0)]);
        arrows.push(Arrow { from: count, to: a, least: -pa, weight });
        arrows.push(Arrow { from: count, to: b, least: -pb, weight });
        count += 1;
    }
    let at = solve(count, &arrows);
    let least = order.iter().flatten().map(|x| at[index[&key(*x)]] - top(*x)).fold(f32::INFINITY, f32::min);
    index.into_iter().map(|(k, n)| (k, (at[n] - least + EDGE).round())).collect()
}

/// How far from a card's top a line coming back into it runs.
fn hat_row(g: &Graph, card: usize, link: usize, s: &Space) -> f32 {
    let hats = &g.hats[card];
    let nth = hats.iter().position(|k| *k == link).unwrap_or(0);
    -(s.by_card + (hats.len() - 1 - nth) as f32 * s.line)
}

/// The upright part of a hop: which rows come to it from before the gap, and which from after.
struct Upright {
    hop: usize,
    low: f32,
    high: f32,
    before: Vec<f32>,
    after: Vec<f32>,
}

/// Give each upright a track, so that lines cross as little as they can and never lie on each other.
fn tracks(all: &[Upright], line: f32) -> (Vec<usize>, usize) {
    const SAME: f32 = 1.;
    let n = all.len();
    // What it costs to have one before another.
    let cost = |s: &Upright, t: &Upright| {
        let cross = s.after.iter().filter(|y| **y > t.low - SAME && **y < t.high + SAME).count() + t.before.iter().filter(|y| **y > s.low - SAME && **y < s.high + SAME).count();
        let lie = s.after.iter().any(|a| t.before.iter().any(|b| (a - b).abs() <= line / 2. + 0.5));
        cross as i32 + if lie { 1000 } else { 0 }
    };
    let mut wants = vec![vec![0i32; n]; n];
    let mut tied = vec![vec![false; n]; n];
    for i in 0..n {
        for j in 0..n {
            if i != j {
                wants[i][j] = cost(&all[i], &all[j]);
                tied[i][j] = all[i].low < all[j].high + line / 2. && all[j].low < all[i].high + line / 2.;
            }
        }
    }
    let mut left: Vec<usize> = (0..n).collect();
    let mut order = Vec::new();
    while !left.is_empty() {
        let burden = |i: usize| left.iter().filter(|j| **j != i).map(|j| wants[i][*j] - wants[*j][i]).sum::<i32>();
        let at = (0..left.len()).min_by_key(|k| burden(left[*k])).unwrap_or(0);
        order.push(left.remove(at));
    }
    let mut track = vec![0usize; n];
    for (k, i) in order.iter().enumerate() {
        track[*i] = order[..k].iter().filter(|j| tied[*i][**j] || wants[**j][*i] != wants[*i][**j]).map(|j| track[*j] + 1).max().unwrap_or(0);
    }
    let used = track.iter().max().map_or(0, |m| m + 1);
    (track, used)
}

/// Everything laid out: where each card is, and the way each link goes, the flow left to right.
struct Laid {
    at: Vec<(f32, f32)>,
    routes: HashMap<usize, Vec<(f32, f32)>>,
    size: (f32, f32),
}

fn lay_out(cards: &[Card], links: &[Link], s: &Space, down: bool) -> Laid {
    let rank = ranks(cards, links);
    let g = graph(cards, links, &rank, down);
    let order = arrange(&g, cards);
    let across = place_across(&g, &order, cards, links, s);
    let depth = order.len();
    let row = |h: &Hop, (x, off): (Slot, f32)| match x {
        Slot::Card(i) if g.hats[i].contains(&h.link) && links[h.link].to == i => across[&(true, i)] + hat_row(&g, i, h.link, s),
        _ => across[&key(x)] + off,
    };
    let mut uprights: Vec<Vec<Upright>> = (0..=depth).map(|_| Vec::new()).collect();
    for (n, h) in g.hops.iter().enumerate() {
        let (a, b) = (row(h, h.a), row(h, h.b));
        if (a - b).abs() < 0.5 && h.sides.0 != h.sides.1 {
            continue;
        }
        let mut u = Upright { hop: n, low: a.min(b), high: a.max(b), before: Vec::new(), after: Vec::new() };
        for (y, before) in [(a, h.sides.0), (b, h.sides.1)] {
            if before { u.before.push(y) } else { u.after.push(y) }
        }
        uprights[h.gap].push(u);
    }
    let mut start = EDGE;
    let mut at = vec![(0., 0.); cards.len()];
    let mut turn: HashMap<usize, f32> = HashMap::new();
    for r in 0..=depth {
        let (track, used) = tracks(&uprights[r], s.line);
        let (first, last) = (r == 0, r == depth);
        for (u, t) in uprights[r].iter().zip(&track) {
            turn.insert(u.hop, start + if first { 0. } else { s.by_card } + *t as f32 * s.line);
        }
        let room = if used == 0 { 0. } else { (used - 1) as f32 * s.line + if first { 0. } else { s.by_card } + if last { 0. } else { s.by_card } };
        start += if first || last { room } else { room.max(s.rank) };
        if last {
            break;
        }
        let own: Vec<usize> = order[r].iter().filter_map(|x| if let Slot::Card(i) = x { Some(*i) } else { None }).collect();
        let most = |f: &dyn Fn(usize) -> f32| own.iter().map(|i| f(*i)).fold(0., f32::max);
        let (before, long, after) = (most(&|i| cards[i].out.0), most(&|i| cards[i].size.0), most(&|i| cards[i].out.1));
        for i in own {
            // A short card in a rank of long ones stands towards the side its lines are on.
            let ins = links.iter().filter(|l| l.to == i).count() as f32;
            let outs = links.iter().filter(|l| l.from == i).map(|l| (l.exit.0 as i32, l.exit.1 as i32)).collect::<HashSet<_>>().len() as f32;
            let lean = if ins + outs == 0. { 0.5 } else { outs / (ins + outs) };
            at[i] = ((start + before + (long - cards[i].size.0) * lean).round(), across[&(true, i)]);
        }
        start += before + long + after;
    }
    let mut routes: HashMap<usize, Vec<(f32, f32)>> = HashMap::new();
    for (n, h) in g.hops.iter().enumerate() {
        let l = &links[h.link];
        let path = routes.entry(h.link).or_insert_with(|| vec![(at[l.from].0 + l.exit.0, at[l.from].1 + l.exit.1)]);
        if let Some(x) = turn.get(&n) {
            path.push((*x, row(h, h.a)));
            path.push((*x, row(h, h.b)));
        }
    }
    for (k, path) in routes.iter_mut() {
        let l = &links[*k];
        let end = (at[l.to].0 + l.entry.0, at[l.to].1 + l.entry.1);
        if let Some(last) = path.last().copied().filter(|_| l.back && !down) {
            path.push((end.0, last.1));
        }
        path.push(end);
        straighten(path);
    }
    let size = cards.iter().zip(&at).fold((0f32, 0f32), |m, (c, p)| (m.0.max(p.0 + c.size.0 + c.out.1), m.1.max(p.1 + c.size.1)));
    let size = routes.values().flatten().fold(size, |m, p| (m.0.max(p.0), m.1.max(p.1)));
    Laid { at, routes, size }
}

/// Without the points in the middle of a straight run.
fn straighten(path: &mut Vec<(f32, f32)>) {
    let mut out: Vec<(f32, f32)> = Vec::with_capacity(path.len());
    for p in path.drain(..) {
        if out.last().is_some_and(|q| (q.0 - p.0).abs() < 0.05 && (q.1 - p.1).abs() < 0.05) {
            continue;
        }
        if let [.., a, b] = out.as_slice() {
            let level = (a.1 - b.1).abs() < 0.05 && (b.1 - p.1).abs() < 0.05;
            let upright = (a.0 - b.0).abs() < 0.05 && (b.0 - p.0).abs() < 0.05;
            if level || upright {
                out.pop();
            }
        }
        out.push(p);
    }
    *path = out;
}

/// The pieces of the graph that nothing joins.
fn pieces(cards: &[Card], links: &[Link]) -> Vec<Vec<usize>> {
    let mut piece: Vec<usize> = (0..cards.len()).collect();
    fn root(piece: &mut [usize], mut n: usize) -> usize {
        while piece[n] != n {
            piece[n] = piece[piece[n]];
            n = piece[n];
        }
        n
    }
    for l in links {
        let (a, b) = (root(&mut piece, l.from), root(&mut piece, l.to));
        piece[a.max(b)] = a.min(b);
    }
    let mut out: Vec<(usize, Vec<usize>)> = Vec::new();
    for i in 0..cards.len() {
        let r = root(&mut piece, i);
        match out.iter_mut().find(|(k, _)| *k == r) {
            Some((_, list)) => list.push(i),
            None => out.push((r, vec![i])),
        }
    }
    out.into_iter().map(|(_, list)| list).collect()
}

/// The definition with every card in its place and every link's way through them.
pub fn tidy(def: &Value, types: &Types, down: bool) -> Value {
    let s = if down { Space { rank: 72., card: 44., by_card: 24., line: 14. } } else { Space { rank: 96., card: 36., by_card: 24., line: 14. } };
    let mut all = cards(def, types, down);
    let links = links(def, types, &mut all, down);
    // Sections are bands of the whole signal, so it is laid out as one.
    let groups = if list(def, "sections").is_empty() { pieces(&all, &links) } else { vec![(0..all.len()).collect()] };
    let mut own: Vec<Option<Card>> = all.into_iter().map(Some).collect();
    let mut at: HashMap<String, Pt> = HashMap::new();
    let mut routes: HashMap<String, Vec<Pt>> = HashMap::new();
    let mut laid: Vec<(Vec<Card>, Vec<Link>, Laid)> = Vec::new();
    for group in groups {
        let cards: Vec<Card> = group.iter().filter_map(|i| own[*i].take()).collect();
        let index = |i: usize| group.iter().position(|g| *g == i);
        let mine: Vec<Link> = links.iter().filter_map(|l| Some(Link { id: l.id.clone(), from: index(l.from)?, to: index(l.to)?, ..*l })).collect();
        let done = lay_out(&cards, &mine, &s, down);
        laid.push((cards, mine, done));
    }
    // Pieces side by side, in rows about half as tall again as they are wide.
    let area: f32 = laid.iter().map(|(.., l)| l.size.0 * l.size.1).sum();
    let widest = laid.iter().map(|(.., l)| if down { l.size.1 } else { l.size.0 }).fold(0., f32::max).max(area.sqrt() * 1.6);
    let (mut x, mut y, mut tall) = (0f32, 0f32, 0f32);
    for (cards, mine, l) in &laid {
        let (w, h) = turned(l.size, down);
        if x > 0. && x + w > widest {
            (x, y, tall) = (0., y + tall + s.rank, 0.);
        }
        let put = |p: (f32, f32)| {
            let (px, py) = turned(p, down);
            (px + x, py + y)
        };
        at.extend(cards.iter().zip(&l.at).map(|(c, p)| (c.id.clone(), put(*p))));
        routes.extend(l.routes.iter().map(|(k, path)| (mine[*k].id.clone(), path.iter().map(|p| put(*p)).collect())));
        x += w + s.rank;
        tall = tall.max(h);
    }
    let mut next = model::with(def.clone(), "layout", Some(json!({"direction": if down { "down" } else { "right" }})));
    let points = |id: &str| routes.get(id).map(|r| r.iter().map(|p| model::at(p.0, p.1)).collect::<Value>());
    model::edit_list(&mut next, "nodes", |l| {
        for n in l {
            if let Some(p) = at.get(text(n, "id")) {
                model::put(n, "position", Some(model::at(p.0, p.1)));
            }
        }
    });
    model::edit_list(&mut next, "triggers", |l| {
        for t in l {
            if let Some(p) = at.get(&trigger_card(text(t, "id"))) {
                model::put(t, "position", Some(model::at(p.0, p.1)));
            }
            let route = points(&format!("trigger-edge:{}", text(t, "id")));
            model::put(t, "route", route);
        }
    });
    model::edit_list(&mut next, "edges", |l| {
        for e in l {
            let route = points(text(e, "id"));
            model::put(e, "route", route);
        }
    });
    let jumps = at.into_iter().filter(|(id, _)| model::interrupt_of(id).is_some()).collect();
    meta::settle_floating(&mut next, types, &jumps);
    next
}

#[cfg(test)]
pub mod check {
    //! A tidied signal looked at the way the canvas will draw it.
    use super::*;

    #[derive(Default, Debug)]
    pub struct Report {
        /// Lines the canvas would not follow, because they miss a handle.
        pub missed: Vec<String>,
        /// Lines that lie on each other.
        pub on_top: Vec<String>,
        /// Lines through a card.
        pub through: Vec<String>,
        /// Cards on cards.
        pub collide: Vec<String>,
        pub crossings: usize,
    }

    type Seg = ((f32, f32), (f32, f32));

    fn segments(route: &[Pt]) -> Vec<Seg> {
        route.windows(2).map(|p| (p[0], p[1])).collect()
    }

    fn beside(s: &Seg, t: &Seg) -> bool {
        let level = |s: &Seg| (s.0.1 - s.1.1).abs() < 0.5;
        let run = |a: (f32, f32), b: (f32, f32)| a.0.max(a.1).min(b.0.max(b.1)) - a.0.min(a.1).max(b.0.min(b.1));
        if level(s) && level(t) && (s.0.1 - t.0.1).abs() < 7.5 {
            return run((s.0.0, s.1.0), (t.0.0, t.1.0)) > 2.;
        }
        !level(s) && !level(t) && (s.0.0 - t.0.0).abs() < 7.5 && run((s.0.1, s.1.1), (t.0.1, t.1.1)) > 2.
    }

    fn cross(s: &Seg, t: &Seg) -> bool {
        let level = |s: &Seg| (s.0.1 - s.1.1).abs() < 0.5;
        let (h, v) = match (level(s), level(t)) {
            (true, false) => (s, t),
            (false, true) => (t, s),
            _ => return false,
        };
        let within = |x: f32, a: f32, b: f32| x > a.min(b) + 0.5 && x < a.max(b) - 0.5;
        within(v.0.0, h.0.0, h.1.0) && within(h.0.1, v.0.1, v.1.1)
    }

    /// The same look at any definition that has places and routes, so ELK's can be judged by it too.
    pub fn look(def: &Value, types: &Types) -> Report {
        let down = model::down(def);
        let mut out = Report::default();
        let boxes: Vec<(String, [f32; 4])> = nodes(def)
            .iter()
            .filter_map(|n| Some((text(n, "id").to_string(), model::spot(n)?, meta::node_height(n, types.of(n), down))))
            .chain(list(def, "triggers").iter().filter_map(|t| Some((trigger_card(text(t, "id")), model::spot(t)?, meta::trigger_height(t)))))
            .map(|(id, (x, y), h)| (id, [x, y, x + NODE_W, y + h]))
            .collect();
        for (i, (a, p)) in boxes.iter().enumerate() {
            for (b, q) in &boxes[i + 1..] {
                if p[0] < q[2] && q[0] < p[2] && p[1] < q[3] && q[1] < p[3] {
                    out.collide.push(format!("{a} on {b}"));
                }
            }
        }
        let mut lines: Vec<(String, String, Vec<Seg>)> = Vec::new();
        for e in list(def, "edges") {
            let (Some(a), Some(b)) = (model::node(def, text(e, "source")), model::node(def, text(e, "target"))) else { continue };
            let (Some(pa), Some(pb)) = (model::spot(a), model::spot(b)) else { continue };
            let route = meta::route_of(e);
            let exit = meta::anchors(a, types.of(a), down).out(port_of(e)).map(|p| (pa.0 + p.0, pa.1 + p.1));
            let input = meta::anchors(b, types.of(b), down).input;
            let fits = matches!((exit, route.first(), route.last()), (Some(x), Some(s), Some(t)) if (x.0 - s.0).abs() < 2. && (x.1 - s.1).abs() < 2. && meta::input_fits((pb.0 + input.0, pb.1 + input.1), *t, down));
            if fits { lines.push((text(e, "id").into(), format!("{}:{}", text(e, "source"), port_of(e)), segments(&route))) } else { out.missed.push(text(e, "id").into()) }
        }
        for (i, (a, from, s)) in lines.iter().enumerate() {
            for (b, other, t) in &lines[i + 1..] {
                if from != other && s.iter().any(|s| t.iter().any(|t| beside(s, t))) {
                    out.on_top.push(format!("{a} on {b}"));
                }
                out.crossings += s.iter().map(|s| t.iter().filter(|t| cross(s, t)).count()).sum::<usize>();
            }
            for (id, r) in &boxes {
                if s.iter().any(|(p, q)| p.0.max(q.0) > r[0] + 1. && p.0.min(q.0) < r[2] - 1. && p.1.max(q.1) > r[1] + 1. && p.1.min(q.1) < r[3] - 1.) {
                    out.through.push(format!("{a} through {id}"));
                }
            }
        }
        out
    }
}
