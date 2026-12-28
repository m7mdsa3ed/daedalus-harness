//! The app's one flowchart: cards joined by lines, on the canvas the signal builder draws on. The control
//! room is one (`graph`), and so is every flowchart an agent draws. It is looked over, brought nearer and
//! moved about the way a signal is, but what is in it belongs to whoever shows it.

mod live;

pub use live::{BAY_PAD, Fact, HANG, Life, Live, Mark, POST_W};

use crate::{
    builder::{
        canvas::{Eye, LEGIBLE, draw_path, grid, inward, measure_here, rim, tip},
        ink::Ink,
        meta::{Face, HANDLE, HEAD_PAD, NODE_W, PILL_GAP, PILL_H, Pt, TITLE_LINE},
        scene::Words,
        wires::{self, Side},
    },
    chips::press,
    float::{self, Contextual as _, Menu},
    i,
    motion::{self, Clock, MORPH, Outline},
    platform::now_ms,
    theme::{self, FONT, MONO, colors, mix},
    ui::{self, Dim, Glyph, col, key, row},
};
use gpui_kit::{prelude::FluentBuilder as _, px as raw, *};
use std::{cell::Cell, collections::HashMap, rc::Rc};
use crate::instant::Instant;

#[derive(Clone, Default, PartialEq)]
pub struct Node {
    pub id: String,
    pub label: String,
    pub text: String,
    pub items: Vec<String>,
    pub glyph: Option<Glyph>,
    pub tone: Option<Hsla>,
    /// "box", "round", "diamond" or "circle". A "dot" says nothing: several lines meet in it.
    pub shape: String,
    /// What kind of thing it is, over its name.
    pub kind: String,
    /// What goes on in it, for one that is not a step of a chart.
    pub live: Option<Live>,
}

impl Node {
    fn life(&self) -> Life {
        self.live.as_ref().map_or(Life::Resting, |l| l.life)
    }

    fn holds(&self) -> bool {
        self.live.as_ref().is_some_and(|l| l.holds)
    }

    /// The card in words, for whoever does not see it.
    fn spoken(&self) -> String {
        let Some(live) = &self.live else { return self.label.clone() };
        let state = match live.life {
            Life::Working => "working",
            Life::Behind => "working in the background",
            Life::Asking => "needs you",
            Life::Failed => "failed",
            Life::Resting => live.rest.as_str(),
        };
        let now = live.now.as_ref().map_or("", |now| now.2.as_str());
        let facts = live.facts.iter().map(|f| f.says.as_str());
        [self.label.as_str(), self.text.as_str(), state, now].into_iter().chain(facts).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(", ")
    }
}

#[derive(Clone, Default, PartialEq)]
pub struct Edge {
    pub from: String,
    pub to: String,
    pub label: String,
    pub dashed: bool,
    pub tone: Option<Hsla>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

/// What the keyboard is in while it is on a chart or its keys.
const CONTEXT: &str = "Flow";
const RANK_GAP: f32 = 56.;
const NODE_GAP: f32 = 28.;
const SAID: f32 = 15.;
const ROUND: f32 = 14.;
const DOT: f32 = 12.;
const MAP: Pt = (150., 96.);
/// The smallest a page of cards is drawn by itself: under this its words are not read, only seen.
pub const READ: f32 = 0.7;
/// The air a page leaves round what it cannot show all of.
const AIR: f32 = 20.;
/// How many cards have a light going round them. Each is painted some thirty times a second, and in a
/// crowd of them none is seen: there the edge is lit and stands still.
const LIGHTS: usize = 8;

/// Rank by longest path with loops turned round, order each rank by its neighbours, then place
/// every box by its own size. Gives each box's place, the whole size, and the edges that go back.
pub fn layout(sizes: &[(f32, f32)], edges: &[(usize, usize)], down: bool) -> (Vec<Rect>, (f32, f32), Vec<bool>) {
    let n = sizes.len();
    let mut out: Vec<Vec<(usize, usize)>> = vec![Vec::new(); n];
    let mut entered = vec![false; n];
    for (k, (a, b)) in edges.iter().enumerate() {
        if a != b {
            out[*a].push((*b, k));
            entered[*b] = true;
        }
    }
    let mut back = vec![false; edges.len()];
    let mut state = vec![0u8; n];
    fn visit(u: usize, out: &[Vec<(usize, usize)>], state: &mut [u8], back: &mut [bool]) {
        state[u] = 1;
        for (v, k) in &out[u] {
            match state[*v] {
                1 => back[*k] = true,
                0 => visit(*v, out, state, back),
                _ => {}
            }
        }
        state[u] = 2;
    }
    let mut roots: Vec<usize> = (0..n).collect();
    roots.sort_by_key(|i| entered[*i]);
    for u in roots {
        if state[u] == 0 {
            visit(u, &out, &mut state, &mut back);
        }
    }
    let dag: Vec<(usize, usize)> = edges.iter().enumerate().filter(|(_, (a, b))| a != b).map(|(k, (a, b))| if back[k] { (*b, *a) } else { (*a, *b) }).collect();
    let mut rank = vec![0usize; n];
    // Longest path: as many passes as there are boxes is always enough, and it stops when it settles.
    for _ in 0..n {
        let mut moved = false;
        for (a, b) in &dag {
            if rank[*b] < rank[*a] + 1 {
                rank[*b] = rank[*a] + 1;
                moved = true;
            }
        }
        if !moved {
            break;
        }
    }
    let mut layers: Vec<Vec<usize>> = vec![Vec::new(); rank.iter().max().map_or(0, |m| m + 1)];
    for i in 0..n {
        layers[rank[i]].push(i);
    }
    let mut slot = vec![0f32; n];
    let reslot = |layer: &[usize], slot: &mut Vec<f32>| {
        for (i, node) in layer.iter().enumerate() {
            slot[*node] = i as f32 / (layer.len().max(2) - 1) as f32;
        }
    };
    layers.iter().for_each(|l| reslot(l, &mut slot));
    for sweep in 0..8 {
        let forward = sweep % 2 == 0;
        let order: Vec<usize> = if forward { (0..layers.len()).collect() } else { (0..layers.len()).rev().collect() };
        for at in order {
            let mean = |i: usize| {
                let near: Vec<f32> = dag.iter().filter_map(|(a, b)| if forward && *b == i { Some(slot[*a]) } else if !forward && *a == i { Some(slot[*b]) } else { None }).collect();
                if near.is_empty() { slot[i] } else { near.iter().sum::<f32>() / near.len() as f32 }
            };
            let mut keyed: Vec<(f32, usize)> = layers[at].iter().map(|i| (mean(*i), *i)).collect();
            keyed.sort_by(|a, b| a.0.total_cmp(&b.0));
            layers[at] = keyed.into_iter().map(|(_, i)| i).collect();
            reslot(&layers[at], &mut slot);
        }
    }
    let along = |i: usize| if down { sizes[i].1 } else { sizes[i].0 };
    let across = |i: usize| if down { sizes[i].0 } else { sizes[i].1 };
    let total = |layer: &[usize]| layer.iter().map(|i| across(*i)).sum::<f32>() + NODE_GAP * layer.len().saturating_sub(1) as f32;
    let spread = layers.iter().map(|l| total(l)).fold(0., f32::max);
    let mut rects = vec![Rect::default(); n];
    let mut cursor = 0.;
    for layer in &layers {
        let thick = layer.iter().map(|i| along(*i)).fold(0., f32::max);
        let mut at = (spread - total(layer)) / 2.;
        for i in layer {
            let middle = cursor + (thick - along(*i)) / 2.;
            let (w, h) = sizes[*i];
            rects[*i] = if down { Rect { x: at, y: middle, w, h } } else { Rect { x: middle, y: at, w, h } };
            at += across(*i) + NODE_GAP;
        }
        cursor += thick + if down { RANK_GAP } else { RANK_GAP + 24. };
    }
    let end = (cursor - if down { RANK_GAP } else { RANK_GAP + 24. }).max(0.);
    (rects, if down { (spread, end) } else { (end, spread) }, back)
}

/// Where a page of cards is looked at from at first: all of it while that can be read, and otherwise as
/// much of it from the top as there is room for.
fn opening(around: [f32; 4], (w, h): Pt) -> Eye {
    let whole = Eye::fitting(around, (w, h), 0.06, 1.);
    if whole.zoom >= READ {
        return whole;
    }
    let wide = around[2] - around[0];
    let zoom = ((w - AIR * 2.) / wide.max(1.)).clamp(READ, 1.);
    let left = ((w - wide * zoom) / 2.).max(AIR);
    Eye { x: left - around[0] * zoom, y: AIR - around[1] * zoom, zoom }
}

/// The same look with this box brought into the room, moved no further than it has to be. `foot` is how
/// much of the room something else lies over.
pub(crate) fn brought(eye: Eye, r: &Rect, (w, h): Pt, foot: f32) -> Eye {
    let by = |a: f32, b: f32, room: f32| {
        if a < AIR || b - a > room - AIR * 2. {
            AIR - a
        } else if b > room - AIR {
            room - AIR - b
        } else {
            0.
        }
    };
    let (p, q) = (eye.screen((r.x, r.y)), eye.screen((r.x + r.w, r.y + r.h)));
    Eye { x: eye.x + by(p.0, q.0, w), y: eye.y + by(p.1, q.1, h - foot), zoom: eye.zoom }
}

/// The card an arrow key leads to from this one: the nearest that way, and rather one straight ahead than
/// one to the side.
pub(crate) fn towards(from: &Rect, all: impl Iterator<Item = (usize, Rect)>, way: Pt) -> Option<usize> {
    let middle = |r: &Rect| (r.x + r.w / 2., r.y + r.h / 2.);
    let at = middle(from);
    all.filter_map(|(n, r)| {
        let to = middle(&r);
        let (dx, dy) = (to.0 - at.0, to.1 - at.1);
        let (ahead, aside) = (dx * way.0 + dy * way.1, (dx * way.1).abs() + (dy * way.0).abs());
        (ahead > 1. && ahead * 2. > aside).then_some((ahead + aside * 2., n))
    })
    .min_by(|a, b| a.0.total_cmp(&b.0))
    .map(|found| found.1)
}

/// A card with its words broken into the lines it shows.
struct Card {
    node: Node,
    title: Words,
    said: Words,
    items: Vec<Words>,
    size: Pt,
    small: bool,
}

impl Card {
    fn new(node: Node) -> Self {
        if node.shape == "dot" {
            return Self { node, title: Words::default(), said: Words::default(), items: Vec::new(), size: (DOT, DOT), small: true };
        }
        if let Some((title, said, size)) = node.live.as_ref().map(|live| live::measure(&node, live)) {
            return Self { node, title, said, items: Vec::new(), size, small: false };
        }
        // One with nothing but a name is as wide as that name.
        let small = node.text.is_empty() && node.items.is_empty() && node.kind.is_empty();
        let room = NODE_W - 24.;
        let title = Words::new(&node.label, Face::Title, if small { 200. } else { room }, 3);
        let said = if node.text.is_empty() { Words::default() } else { Words::new(&node.text, Face::Desc, room, 4) };
        let items: Vec<Words> = node.items.iter().map(|i| Words::new(i, Face::Desc, room - 18., 2)).collect();
        let lines = |w: &Words| w.lines.len() as f32;
        let size = if small {
            let widest = title.lines.iter().map(|l| l.chars().count()).max().unwrap_or(0) as f32 * 7.3;
            let extra = if node.glyph.is_some() { 50. } else { 28. } + if node.shape == "diamond" { 18. } else { 0. };
            ((widest + extra).clamp(84., NODE_W + 20.), 22. + TITLE_LINE * lines(&title))
        } else {
            let mut h = HEAD_PAD * 2. + PILL_H + PILL_GAP + TITLE_LINE * lines(&title);
            if !said.lines.is_empty() {
                h += 3. + SAID * lines(&said);
            }
            if !items.is_empty() {
                h += 8. + items.iter().map(|i| 3. + SAID * lines(i)).sum::<f32>();
            }
            (NODE_W, h)
        };
        Self { node, title, said, items, size, small }
    }
}

/// Where each card stands, from their sizes, which are joined to which, and the room to see them in.
pub type Arrange = Rc<dyn Fn(&[Pt], &[(usize, usize)], Pt) -> Vec<Rect>>;

/// What a card does besides being looked at: a press on it, the Enter key on the one that is picked, the menu
/// a right click opens, and the key that folds a bay. All are told which card it was.
#[derive(Clone)]
pub struct Hands {
    pub pick: Rc<dyn Fn(&str, &ClickEvent, &mut Window, &mut App)>,
    pub open: Rc<dyn Fn(&str, &mut Window, &mut App)>,
    pub offer: Rc<dyn Fn(&str, Menu, &mut Window, &mut App) -> Menu>,
    pub fold: Rc<dyn Fn(&str, &mut Window, &mut App)>,
}

enum Drag {
    /// All of it: where the button went down, and where the pointer was last.
    Pan { from: Pt, at: Pt },
    Card { id: String, from: Pt, at: Pt, moved: bool },
    /// The map: how much of the flow a dot of it is and where its corner is, as they were when it was pressed.
    Map { scale: f32, off: Pt },
}

struct Going {
    from: Eye,
    to: Eye,
    start: Instant,
    ms: f32,
}

/// A flowchart and how it is being looked at.
pub struct Flow {
    nodes: Vec<Node>,
    edges: Vec<Edge>,
    down: bool,
    cards: Vec<Card>,
    /// Where each card belongs, and which lines go back.
    places: Vec<Rect>,
    links: Vec<(usize, usize, usize, bool)>,
    arrange: Option<Arrange>,
    /// Where the reader has put one instead.
    moved: HashMap<String, Pt>,
    /// Where each of them is on its way to its place.
    travels: HashMap<String, (Outline, Clock)>,
    eye: Eye,
    place: Rc<Cell<Bounds<Pixels>>>,
    /// Where the map is drawn.
    map: Rc<Cell<Bounds<Pixels>>>,
    /// How much of its foot whoever shows it has laid something over.
    foot: f32,
    /// It is one stop of the Tab key, and the arrows go from card to card. A page has the keyboard as well while
    /// it was the last thing pressed.
    focus: Option<FocusHandle>,
    /// Where the card that was picked is drawn, for its menu.
    seat: ui::Seat,
    fitted: bool,
    /// The room it was fitted to: more or less of it is fitted again, until the reader looks round.
    fitted_to: Pt,
    /// Whether it was looked at from anywhere but where it opened.
    steered: bool,
    /// The reader asked to see all of it, however small that is.
    whole: bool,
    going: Option<Going>,
    drag: Option<Drag>,
    /// The press that is going on, or was the last, pulled it along and was not one on a card.
    panned: bool,
    over: Option<String>,
    picked: Option<String>,
    hands: Option<Hands>,
    opened: Instant,
    /// It has the page to itself: a wheel comes nearer rather than going on down the page, and a card is
    /// where its page puts it, with those it sent out hanging under it.
    page: bool,
}

impl Flow {
    pub fn new(page: bool, window: &mut Window) -> Self {
        measure_here(window);
        Self {
            nodes: Vec::new(),
            edges: Vec::new(),
            down: true,
            cards: Vec::new(),
            places: Vec::new(),
            links: Vec::new(),
            arrange: None,
            moved: HashMap::new(),
            travels: HashMap::new(),
            eye: Eye { x: 0., y: 0., zoom: 1. },
            place: Default::default(),
            map: Default::default(),
            foot: 0.,
            focus: None,
            seat: Default::default(),
            fitted: false,
            fitted_to: (0., 0.),
            steered: false,
            whole: false,
            going: None,
            drag: None,
            panned: false,
            over: None,
            picked: None,
            hands: None,
            opened: Instant::now(),
            page,
        }
    }

    /// The card that was picked.
    pub fn picked(&self) -> Option<&str> {
        self.picked.as_deref()
    }

    pub fn let_go(&mut self, cx: &mut Context<Self>) {
        if self.picked.take().is_some() {
            cx.notify();
        }
    }

    fn nth(&self, id: &str) -> Option<usize> {
        self.nodes.iter().position(|n| n.id == id)
    }

    /// Pick this card and go to where it can be read.
    fn go_to(&mut self, nth: usize, cx: &mut Context<Self>) {
        self.picked = Some(self.nodes[nth].id.clone());
        self.bring(nth, true, cx);
        cx.notify();
    }

    /// Bring a card into view. `near` also comes closer when its words are too small to read.
    fn bring(&mut self, nth: usize, near: bool, cx: &mut Context<Self>) {
        let (w, h) = self.size();
        if w < 2. {
            return;
        }
        let mut r = self.places[nth];
        // Of a bay it is the head that says something.
        if self.nodes[nth].holds() {
            r.h = self.cards[nth].size.1;
        }
        let from = self.going.as_ref().map_or(self.eye, |g| g.to);
        let eye = if near && from.zoom < READ { from.zoomed((w / 2., h / 2.), READ) } else { from };
        let to = brought(eye, &r, (w, h), self.foot);
        if to != from {
            self.steered = true;
            self.go(to, 260, cx);
        }
    }

    /// Something lies over this much of its foot from now on. What was picked comes out from under it.
    pub fn set_foot(&mut self, foot: f32, cx: &mut Context<Self>) {
        if self.foot == foot {
            return;
        }
        self.foot = foot;
        if let Some(nth) = self.picked.as_deref().and_then(|id| self.nth(id)) {
            self.bring(nth, false, cx);
        }
        cx.notify();
    }

    /// Go to the next card that wants somebody, after the one that is picked. Says whether there was one.
    pub fn next_wanting(&mut self, cx: &mut Context<Self>) -> bool {
        let from = self.picked.as_deref().and_then(|id| self.nth(id)).map_or(0, |n| n + 1);
        let count = self.nodes.len();
        let next = (0..count).map(|k| (from + k) % count).find(|n| matches!(self.nodes[*n].life(), Life::Asking | Life::Failed));
        if let Some(nth) = next {
            self.go_to(nth, cx);
        }
        next.is_some()
    }

    /// An arrow key.
    fn walk(&mut self, way: Pt, cx: &mut Context<Self>) {
        let to = match self.picked.as_deref().and_then(|id| self.nth(id)) {
            Some(n) => {
                let r = self.places[n];
                // A bay is left from its head.
                let from = if self.nodes[n].holds() { Rect { h: 1., ..r } } else { r };
                towards(&from, self.places.iter().copied().enumerate().filter(|(k, _)| *k != n && !self.nodes[*k].holds()), way)
            }
            None => self.nodes.iter().position(|n| !n.holds()),
        };
        if let Some(nth) = to {
            self.go_to(nth, cx);
        }
    }

    /// A second has passed. Only a card that counts them is drawn again for it.
    pub fn tick(&mut self, cx: &mut Context<Self>) {
        if self.nodes.iter().any(|n| n.live.as_ref().is_some_and(|l| l.since.is_some())) {
            cx.notify();
        }
    }

    /// What it shows from now on. `arrange` is for one who knows better than the layout here where each
    /// card stands.
    pub fn show(&mut self, nodes: Vec<Node>, edges: Vec<Edge>, down: bool, arrange: Option<Arrange>, hands: Option<Hands>, cx: &mut Context<Self>) {
        (self.arrange, self.hands) = (arrange, hands);
        if self.nodes == nodes && self.edges == edges && self.down == down {
            return;
        }
        let index: HashMap<&str, usize> = nodes.iter().enumerate().map(|(n, node)| (node.id.as_str(), n)).collect();
        let known: Vec<(usize, usize, usize)> = edges.iter().enumerate().filter_map(|(n, e)| Some((n, *index.get(e.from.as_str())?, *index.get(e.to.as_str())?))).collect();
        let pairs: Vec<(usize, usize)> = known.iter().map(|k| (k.1, k.2)).collect();
        // The words of one that says the same as before are broken into lines already.
        let mut had: HashMap<String, Card> = self.cards.drain(..).map(|c| (c.node.id.clone(), c)).collect();
        self.cards = nodes.iter().map(|n| had.remove(&n.id).filter(|c| c.node == *n).unwrap_or_else(|| Card::new(n.clone()))).collect();
        let sizes: Vec<Pt> = self.cards.iter().map(|c| c.size).collect();
        // Whoever knows better where each card stands is asked in `settle`, and nothing of theirs goes back.
        let (rects, back) = if self.arrange.is_some() {
            (vec![Rect::default(); sizes.len()], vec![false; pairs.len()])
        } else {
            let (rects, _, back) = layout(&sizes, &pairs, down);
            (rects, back)
        };
        let shape = |f: &Self| (f.nodes.len(), f.down);
        let before = shape(self);
        self.places = rects;
        self.links = known.into_iter().zip(back).map(|((n, a, b), back)| (n, a, b, back)).collect();
        (self.nodes, self.edges, self.down) = (nodes, edges, down);
        if self.travels.len() > self.nodes.len() {
            let here: std::collections::HashSet<&str> = self.nodes.iter().map(|n| n.id.as_str()).collect();
            self.travels.retain(|id, _| here.contains(id.as_str()));
        }
        self.settle();
        // Until the reader has looked round for themselves, all of it stays in view.
        if self.fitted && !self.steered && before != shape(self) {
            self.fit(380, cx);
        }
        cx.notify();
    }

    /// Put each card where whoever shows them wants it, in the room there is now.
    fn settle(&mut self) {
        let Some(arrange) = self.arrange.clone() else { return };
        let sizes: Vec<Pt> = self.cards.iter().map(|c| c.size).collect();
        let pairs: Vec<(usize, usize)> = self.links.iter().map(|l| (l.1, l.2)).collect();
        self.places = arrange(&sizes, &pairs, self.size());
    }

    fn around(&self) -> Option<[f32; 4]> {
        self.places.iter().zip(&self.nodes).map(|(r, n)| {
            let (x, y) = self.moved.get(&n.id).copied().unwrap_or((r.x, r.y));
            [x, y, x + r.w, y + r.h]
        }).reduce(|a, b| [a[0].min(b[0]), a[1].min(b[1]), a[2].max(b[2]), a[3].max(b[3])])
    }

    /// How tall it is when it is drawn as large as life, in this width.
    fn tall(&self, width: f32) -> f32 {
        let Some(a) = self.around() else { return 120. };
        let (w, h) = (a[2] - a[0], a[3] - a[1]);
        let zoom = (width / (w * 1.06)).min(1.);
        h * zoom * 1.12 + 56.
    }

    fn size(&self) -> Pt {
        let s = self.place.get().size;
        (f32::from(s.width), f32::from(s.height))
    }

    fn here(&self, p: Point<Pixels>) -> Pt {
        let o = self.place.get().origin;
        (f32::from(p.x - o.x), f32::from(p.y - o.y))
    }

    fn go(&mut self, to: Eye, ms: u64, cx: &mut Context<Self>) {
        if ms == 0 || motion::calm() {
            (self.eye, self.going) = (to, None);
        } else {
            self.going = Some(Going { from: self.eye, to, start: Instant::now(), ms: ms as f32 });
        }
        cx.notify();
    }

    fn fit(&mut self, ms: u64, cx: &mut Context<Self>) {
        let size = self.size();
        if let Some(a) = self.around().filter(|_| size.0 > 2.) {
            let to = if self.page && !self.whole { opening(a, size) } else { Eye::fitting(a, size, 0.05, 1.) };
            self.go(to, ms, cx);
        }
    }

    fn see_all(&mut self, cx: &mut Context<Self>) {
        (self.steered, self.whole) = (false, true);
        self.moved.clear();
        self.fit(320, cx);
    }

    fn nearer(&mut self, by: f32, cx: &mut Context<Self>) {
        self.steered = true;
        let from = self.going.as_ref().map_or(self.eye, |g| g.to);
        let (w, h) = self.size();
        self.go(from.zoomed((w / 2., h / 2.), from.zoom * by), 180, cx);
    }

    fn drags(&mut self, position: Point<Pixels>, cx: &mut Context<Self>) {
        let here = self.here(position);
        let zoom = self.eye.zoom;
        let (room, map) = (self.size(), self.map.get().origin);
        match &mut self.drag {
            Some(Drag::Map { scale, off }) => {
                let to = (f32::from(position.x - map.x) * *scale + off.0, f32::from(position.y - map.y) * *scale + off.1);
                (self.eye.x, self.eye.y) = (room.0 / 2. - to.0 * zoom, room.1 / 2. - to.1 * zoom);
                (self.steered, self.going) = (true, None);
            }
            Some(Drag::Pan { from, at }) => {
                (self.eye.x, self.eye.y) = (self.eye.x + here.0 - at.0, self.eye.y + here.1 - at.1);
                *at = here;
                // A press with a little shake in it is still a press.
                self.panned |= (here.0 - from.0).hypot(here.1 - from.1) > 4.;
                self.steered |= self.panned;
                self.going = None;
            }
            Some(Drag::Card { id, from, at, moved }) => {
                let by = ((here.0 - at.0) / zoom, (here.1 - at.1) / zoom);
                if *moved || by.0.hypot(by.1) * zoom > 4. {
                    *moved = true;
                    self.moved.insert(id.clone(), (from.0 + by.0, from.1 + by.1));
                }
            }
            None => return,
        }
        cx.notify();
    }

    /// Where each card is drawn now: one that was put elsewhere is on its way there, and a bay on its way to
    /// being as large as what stands in it.
    fn drawn(&mut self, window: &mut Window) -> Vec<Rect> {
        let Self { places, nodes, moved, travels, drag, .. } = self;
        let held = match drag { Some(Drag::Card { id, .. }) => Some(id.as_str()), _ => None };
        let mut going = false;
        let rects = places.iter().zip(nodes.iter()).map(|(r, n)| {
            let (x, y) = moved.get(&n.id).copied().unwrap_or((r.x, r.y));
            let to = Rect { x, y, ..*r };
            let Some((outline, clock)) = travels.get_mut(&n.id) else {
                travels.insert(n.id.clone(), (Outline::new(Bounds::new(point(raw(x), raw(y)), size(raw(r.w), raw(r.h)))), Clock::default()));
                return to;
            };
            let at = outline.at();
            let there = |a: f32, b: f32| (a - b).abs() < 0.01;
            if outline.resting() && there(at[0], x) && there(at[1], y) && there(at[2], r.w) && there(at[3], r.h) {
                return to;
            }
            outline.go([x, y, r.w, r.h], clock.tick(), if held == Some(&n.id) { motion::AT_ONCE } else { MORPH });
            if outline.resting() { clock.stop() } else { going = true }
            let [x, y, w, h] = outline.at();
            // The words in a card take their room at once.
            if n.holds() { Rect { x, y, w, h } } else { Rect { x, y, ..*r } }
        }).collect();
        if going {
            window.request_animation_frame();
        }
        rects
    }

    /// How far the nth card has come in since it was opened.
    fn arrived(&self, nth: usize) -> f32 {
        if motion::calm() {
            return 1.;
        }
        ui::ease_out(((self.opened.elapsed().as_secs_f32() * 1000. - nth.min(24) as f32 * 40.) / 420.).clamp(0., 1.))
    }

    /// What every card is to a hand, to the keys and to a screen reader. `origin` is where it is drawn.
    fn answers(&self, n: &Node, origin: Pt, round: f32, ink: &Ink, window: &mut Window, cx: &mut Context<Self>) -> Stateful<Div> {
        let (name, seen_as) = (n.id.clone(), n.id.clone());
        let focus = self.page.then(|| window.use_keyed_state(SharedString::from(format!("flow-focus-{}", n.id)), cx, |_, cx| cx.focus_handle()).read(cx).clone());
        let ring = ink.c.tint.opacity(0.45);
        let offer = self.hands.as_ref().map(|h| (h.offer.clone(), n.id.clone()));
        let seat = (self.picked.as_deref() == Some(&n.id)).then(|| self.seat.clone());
        div()
            .id(SharedString::from(format!("flow-card-{}", n.id)))
            .debug_selector(move || format!("card {seen_as}"))
            .rounded(raw(round * self.eye.zoom))
            .when_some(focus, |d, focus| {
                // The arrows come to every card but a bay, which they go into. That one is a stop of its own.
                d.role(Role::Button).aria_label(n.spoken()).track_focus(&focus.tab_stop(n.holds())).focus_visible(move |s| s.shadow(vec![BoxShadow::new(raw(0.), raw(0.), ring).spread_radius(raw(3.))]))
            })
            .when_some(offer, |d, (offer, id)| d.context(move |menu, window, cx| offer(&id, menu, window, cx)))
            .when_some(seat, |d, seat| d.child(canvas(move |bounds, _, _| seat.set(bounds), |_, _, _, _| {}).absolute().inset_0()))
            .on_click(cx.listener(move |this, e: &ClickEvent, window, cx| {
                cx.stop_propagation();
                // Only a mouse pulls it along by a card. A tap and a key are always a press.
                let pulled = this.panned && matches!(e, ClickEvent::Mouse(_));
                if pulled || this.moved.get(&name).is_some_and(|p| (p.0 - origin.0).hypot(p.1 - origin.1) > 3.) {
                    return;
                }
                // The second press of two is only for whoever shows it. On a page it is a press beside the
                // cards that lets go.
                if e.click_count() < 2 {
                    this.picked = if this.picked.as_deref() == Some(&name) && !this.page { None } else { Some(name.clone()) };
                }
                if let Some(hands) = this.hands.clone() {
                    (hands.pick)(&name, e, window, cx);
                }
                cx.notify();
            }))
    }

    /// A card that has others standing in it.
    fn bay(&self, nth: usize, r: &Rect, ink: &Ink, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let card = &self.cards[nth];
        let (n, c, z) = (&card.node, ink.c, self.eye.zoom);
        let p = |v: f32| raw(v * z);
        let (sx, sy) = self.eye.screen((r.x, r.y));
        let on = self.picked.as_deref() == Some(&n.id);
        let come = self.arrived(nth);
        let head = n.live.as_ref().filter(|_| z > LEGIBLE).map(|live| live::bay(live, &card.title, &card.said, ink, z, cx));
        let folds = n.live.as_ref().and_then(|live| live.folded).zip(self.hands.as_ref()).filter(|_| z > 0.5).map(|(folded, hands)| {
            let (fold, id) = (hands.fold.clone(), n.id.clone());
            let (glyph, says) = if folded { (i!("chevron-right"), "Show its threads") } else { (i!("chevron-down"), "Fold its threads away") };
            div().absolute().top(p(8.)).right(p(8.)).child(key(SharedString::from(format!("flow-fold-{}", n.id)), glyph, says).dim(if ui::narrow() { Dim::Md } else { Dim::Xs }).on_click(move |_, window, cx| fold(&id, window, cx)))
        });
        self.answers(n, (r.x, r.y), 18., ink, window, cx)
            .absolute()
            .left(raw(sx))
            .top(raw(sy + (1. - come) * 10.))
            .w(p(r.w))
            .h(p(r.h))
            .opacity(come)
            .cursor_pointer()
            .bg(if c.dark { mix(c.foreground, 4., c.background) } else { mix(c.card, 62., ink.canvas) })
            .border(raw(1.))
            .border_color(if on { if c.dark { mix(c.ring, 80., c.foreground) } else { c.primary } } else { c.rim })
            .children(head)
            .children(folds)
            .into_any_element()
    }

    /// `runs` is whether the light of one at work goes round it.
    fn card(&self, nth: usize, r: &Rect, runs: bool, ink: &Ink, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let card = &self.cards[nth];
        let (n, c, z) = (&card.node, ink.c, self.eye.zoom);
        let p = |v: f32| raw(v * z);
        if n.shape == "dot" {
            let (x, y) = self.eye.screen((r.x, r.y));
            return div().absolute().left(raw(x)).top(raw(y)).w(p(r.w)).h(p(r.h)).rounded_full().bg(ink.line_strong).opacity(self.arrived(nth)).into_any_element();
        }
        let life = n.life();
        let wants = matches!(life, Life::Asking | Life::Failed);
        let tone = match life { Life::Asking => c.warning, Life::Failed => c.destructive, _ => n.tone.unwrap_or_else(|| ink.cat(match n.shape.as_str() { "diamond" => "time", "round" | "circle" => "integration", _ => "data" })) };
        let (sx, sy) = self.eye.screen((r.x, r.y));
        let on = self.picked.as_deref() == Some(&n.id);
        let hovered = self.over.as_deref() == Some(&n.id);
        let lifted = matches!(&self.drag, Some(Drag::Card { id, moved: true, .. }) if *id == n.id);
        let warm = motion::follow(SharedString::from(format!("flow-warm-{}", n.id)), if hovered || lifted { 1. } else { 0. }, motion::QUICK, window, cx).clamp(0., 1.);
        let come = self.arrived(nth);
        let radius = match n.shape.as_str() { "round" | "circle" if card.small => r.h / 2., "diamond" => 7., _ => ROUND };
        let line = if on { if c.dark { mix(c.ring, 80., c.foreground) } else { c.primary } } else { ui::blend(mix(tone, if wants { 60. } else { 26. }, c.border), ink.line_strong, warm) };
        let shade = |y: f32, blur: f32, alpha: f32| BoxShadow::new(raw(0.), p(y), hsla(0., 0., 0., alpha)).blur_radius(p(blur)).spread_radius(p(-10.));
        let mut shadow = vec![shade(6. + 8. * warm, 16. + 14. * warm, if c.dark { 0.6 } else { 0.22 + 0.08 * warm })];
        if on {
            shadow.push(BoxShadow::new(raw(0.), raw(0.), ink.accent_soft).spread_radius(raw((3. * z).max(1.5))));
        }
        // What goes on is quiet until it wants somebody, so what does is seen from across the room.
        let (top, foot) = match (n.live.is_some(), wants) {
            (true, true) if c.dark => (20., 12.),
            (true, true) => (14., 8.),
            (true, false) => (0., 0.),
            (false, _) if c.dark => (14., 5.),
            (false, _) => (9., 3.),
        };
        let lines = |words: &Words, face: Face, tall: f32, color: Hsla| {
            let (size, weight, mono) = face.font();
            col().font_family(if mono { MONO } else { FONT }).text_size(p(size)).font_weight(FontWeight(weight)).text_color(color).children(words.lines.iter().map(|l| div().h(p(tall)).line_height(p(tall)).whitespace_nowrap().overflow_hidden().when(gpui_kit::reads_rtl(l), |d| d.text_right()).child(l.clone())))
        };
        let glyph = n.glyph.map(|g| svg().path(g).size(p(13.)).flex_shrink_0().text_color(tone));
        let inner = if z <= LEGIBLE {
            None
        } else if let Some(live) = &n.live {
            Some(live::post(n, live, &card.title, ink, z, tone, window, cx))
        } else if card.small {
            Some(row().size_full().justify_center().gap(p(8.)).px(p(12.)).children(glyph).child(lines(&card.title, Face::Title, TITLE_LINE, c.foreground).items_center()))
        } else {
            let kind = if n.kind.is_empty() { match n.shape.as_str() { "diamond" => "Decision", "round" | "circle" => "State", _ => "Step" }.to_string() } else { n.kind.clone() };
            Some(
                col()
                    .px(p(12.))
                    .py(p(HEAD_PAD))
                    .child(
                        row()
                            .h(p(PILL_H))
                            .mb(p(PILL_GAP))
                            .gap(p(5.))
                            .text_size(p(10.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(tone)
                            .children(glyph)
                            .child(div().min_w_0().truncate().child(kind.to_uppercase())),
                    )
                    .child(lines(&card.title, Face::Title, TITLE_LINE, c.foreground))
                    .when(!card.said.lines.is_empty(), |d| d.child(div().mt(p(3.)).child(lines(&card.said, Face::Desc, SAID, c.muted_fg))))
                    .when(!card.items.is_empty(), |d| {
                        d.child(col().mt(p(8.)).children(card.items.iter().map(|item| row().items_start().pt(p(3.)).gap(p(6.)).child(div().pt(p(2.)).child(svg().path(i!("check")).size(p(11.)).text_color(tone))).child(lines(item, Face::Desc, SAID, ink.soft)))))
                    }),
            )
        };
        let (id, name) = (n.id.clone(), n.id.clone());
        let origin = (r.x, r.y);
        let way = |d: Div, at: Pt| {
            let side = HANDLE;
            d.absolute().left(p(at.0 - side / 2.)).top(p(at.1 - side / 2.)).size(p(side)).rounded_full().border(raw(z.max(0.6) * 1.5)).border_color(ink.line_strong).bg(c.card)
        };
        // Those that hang on one another are close enough to be seen as joined without it.
        let joined = |at: fn(&(usize, usize, usize, bool)) -> usize| !self.page && self.links.iter().any(|l| at(l) == nth);
        let (enters, leaves) = (joined(|l| l.2), joined(|l| l.1));
        let (into, out) = if self.down { ((r.w / 2., 0.), (r.w / 2., r.h)) } else { ((0., r.h / 2.), (r.w, r.h / 2.)) };
        let size_ = (r.w, r.h);
        self.answers(n, origin, radius, ink, window, cx)
            .absolute()
            .left(raw(sx))
            .top(raw(sy + (1. - come) * 10. - 2. * z * warm))
            .w(p(r.w))
            .h(p(r.h))
            .opacity(come)
            .cursor(if lifted { CursorStyle::ClosedHand } else { CursorStyle::PointingHand })
            .child(div().absolute().inset_0().rounded(p(radius)).bg(linear_gradient(180., linear_color_stop(mix(tone, top, c.card), 0.), linear_color_stop(mix(tone, foot, c.card), 0.7))).border(raw(z.max(0.5))).border_color(line).shadow(shadow).children(inner))
            .when(enters && z > 0.12, |d| d.child(way(div(), inward(into, self.down, 1.))))
            .when(leaves && z > 0.12, |d| d.child(way(div(), inward(out, self.down, -1.))))
            .when(life == Life::Working, |d| d.child(orbit(size_, tone, z, runs)))
            .on_hover(cx.listener(move |this, on: &bool, _, cx| {
                if *on { this.over = Some(id.clone()) } else if this.over.as_deref() == Some(&id) { this.over = None }
                cx.notify();
            }))
            // On a page of its own a card stays where it was put, and a press on it pulls all of them along.
            .when(!self.page, |d| {
                d.on_mouse_down(MouseButton::Left, cx.listener(move |this, e: &MouseDownEvent, _, cx| {
                    cx.stop_propagation();
                    let at = this.here(e.position);
                    this.panned = false;
                    this.drag = Some(Drag::Card { id: name.clone(), from: origin, at, moved: false });
                    cx.notify();
                }))
            })
            .into_any_element()
    }

    /// The lines, each as the points it turns at.
    fn wires(&self, rects: &[Rect]) -> Vec<(usize, Vec<Pt>)> {
        let mut lane = 0;
        let far = rects.iter().map(|r| if self.down { r.x + r.w } else { r.y + r.h }).fold(0., f32::max);
        self.links.iter().map(|&(n, a, b, back)| {
            let (f, t) = (rects[a], rects[b]);
            let points = if self.page {
                // Down from the corner of the one, and in to the first line of the other.
                let (x, y) = (f.x + HANG / 2., t.y + live::ARRIVES);
                vec![(x, f.y + f.h), (x, y), (t.x, y)]
            } else if back {
                lane += 1;
                let out = far + 14. + 16. * lane as f32;
                if self.down {
                    let (y1, y2) = (f.y + f.h / 2., t.y + t.h / 2.);
                    vec![(f.x + f.w, y1), (out, y1), (out, y2), (t.x + t.w, y2)]
                } else {
                    let (x1, x2) = (f.x + f.w / 2., t.x + t.w / 2.);
                    vec![(x1, f.y + f.h), (x1, out), (x2, out), (x2, t.y + t.h)]
                }
            } else if self.down {
                wires::stepped((f.x + f.w / 2., f.y + f.h), Side::Bottom, (t.x + t.w / 2., t.y), Side::Top, 18.)
            } else {
                wires::stepped((f.x + f.w, f.y + f.h / 2.), Side::Right, (t.x, t.y + t.h / 2.), Side::Left, 18.)
            };
            (n, points)
        }).collect()
    }
}

/// A light that goes round a card at work. The window moves it by itself, so nothing is drawn again for it.
/// All of the edge is lit a little: what moves is kept among what it lay on the first time it was painted.
fn orbit(size: Pt, tone: Hsla, z: f32, runs: bool) -> impl IntoElement {
    let runs = runs && !motion::calm();
    let edge = rim(size);
    let whole = wires::long(&edge);
    // Twice round, so that a piece of it may go past where it starts.
    let twice: Vec<Pt> = edge.iter().chain(&edge[1..]).copied().collect();
    canvas(|_, _, _| {}, move |bounds, _, window, cx| {
        let paint = move |window: &mut Window| {
            let line = |points: &[Pt], wide: f32, tone: Hsla, window: &mut Window| {
                let mut path = PathBuilder::stroke(raw((wide * z).max(0.8)));
                for (n, p) in points.iter().enumerate() {
                    let p = bounds.origin + point(raw(p.0 * z), raw(p.1 * z));
                    if n == 0 { path.move_to(p) } else { path.line_to(p) }
                }
                if let Ok(path) = path.build() {
                    window.paint_path(path, tone);
                }
            };
            line(&edge, 1.2, tone.opacity(if runs { 0.22 } else { 0.4 }), window);
            if !runs {
                return;
            }
            // Threads that all end at its head and start one after another, so it fades without a seam.
            const THREADS: usize = 12;
            let head = whole + now_ms().rem_euclid(3_200) as f32 / 3_200. * whole;
            let long = whole * 0.34;
            for k in 0..THREADS {
                line(&wires::piece(&twice, head - long * (1. - k as f32 / THREADS as f32), head), 1.6, tone.opacity(0.1), window);
            }
        };
        if runs { window.paint_moving(motion::EVERY, paint, cx) } else { paint(window) }
    })
    .absolute()
    .inset_0()
}

impl Render for Flow {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let ink = Ink::new(&c);
        let (wide, tall) = self.size();
        let other = (self.fitted_to.0 - wide).abs().max((self.fitted_to.1 - tall).abs()) > 1.;
        if wide > 2. && !self.nodes.is_empty() && (!self.fitted || other) {
            self.fitted_to = (wide, tall);
            self.settle();
            if !self.fitted {
                (self.fitted, self.opened) = (true, Instant::now());
            }
            if !self.steered {
                self.fit(0, cx);
            }
        }
        if let Some(g) = &self.going {
            let t = (g.start.elapsed().as_secs_f32() * 1000. / g.ms).clamp(0., 1.);
            self.eye = g.from.towards(&g.to, ui::ease_out(t));
            if t >= 1. { self.going = None } else { window.request_animation_frame() }
        }
        let count = self.nodes.len();
        if self.arrived(count) < 1. {
            window.request_animation_frame();
        }
        let rects = self.drawn(window);
        // One that was put away under the pointer was never told that the pointer left it.
        let hand = self.eye.flow(self.here(window.mouse_position()));
        let on = |r: &Rect| hand.0 > r.x - 4. && hand.0 < r.x + r.w + 4. && hand.1 > r.y - 4. && hand.1 < r.y + r.h + 4.;
        if self.over.as_ref().is_some_and(|id| !self.nodes.iter().zip(&rects).any(|(n, r)| n.id == *id && on(r))) {
            self.over = None;
        }
        let eye = self.eye;
        let z = eye.zoom;
        let lines_in = self.arrived(count.min(8) + 3);
        let wires_ = self.wires(&rects);
        struct Line {
            points: Vec<Pt>,
            tone: Hsla,
            thick: f32,
            dash: Option<[f32; 2]>,
        }
        // Every line is a shape to be cut anew, so none is made that nobody sees.
        let passes = |points: &[Pt]| {
            let a = points.iter().fold((f32::MAX, f32::MAX), |a, p| (a.0.min(p.0), a.1.min(p.1)));
            let b = points.iter().fold((f32::MIN, f32::MIN), |b, p| (b.0.max(p.0), b.1.max(p.1)));
            let (a, b) = (eye.screen(a), eye.screen(b));
            wide < 2. || b.0 > -20. && b.1 > -20. && a.0 < wide + 20. && a.1 < tall + 20.
        };
        let lines: Vec<Line> = wires_.iter().filter(|(_, points)| passes(points)).map(|(n, points)| {
            let e = &self.edges[*n];
            let near = self.over.as_ref().is_some_and(|o| *o == e.from || *o == e.to);
            let tone = if near { c.primary } else { e.tone.unwrap_or(ink.edge) };
            Line { points: points.clone(), tone: ui::blend(ink.canvas, tone.opacity(1.), tone.a.max(0.35) * lines_in), thick: if near { 1.9 } else { 1.4 }, dash: e.dashed.then_some([5., 4.]) }
        }).collect();
        let labels: Vec<AnyElement> = wires_.iter().filter(|(n, points)| !self.edges[*n].label.is_empty() && z > LEGIBLE && passes(points)).map(|(n, points)| {
            let e = &self.edges[*n];
            let (x, y) = eye.screen(wires::along(points, wires::long(points) / 2.));
            let p = |v: f32| raw(v * z);
            let tone = e.tone.unwrap_or(c.muted_fg);
            row().absolute().left(raw(x) - p(100.)).top(raw(y) - p(12.)).w(p(200.)).h(p(24.)).justify_center().opacity(lines_in).child(div().max_w_full().truncate().px(p(9.)).h(p(20.)).line_height(p(20.)).rounded(p(10.)).bg(mix(tone, 12., c.card)).shadow(ui::shadow_edge()).text_size(p(11.)).font_weight(FontWeight::MEDIUM).text_color(if e.tone.is_some() { tone } else { c.foreground }).child(e.label.clone())).into_any_element()
        }).collect();
        let seen = |r: &Rect| {
            let (a, b) = (eye.screen((r.x, r.y)), eye.screen((r.x + r.w, r.y + r.h)));
            wide < 2. || b.0 > -40. && b.1 > -40. && a.0 < wide + 40. && a.1 < tall + 40.
        };
        // A bay is under the lines between those that stand in it.
        let (bays, mut order): (Vec<usize>, Vec<usize>) = (0..count).filter(|n| seen(&rects[*n])).partition(|n| self.nodes[*n].holds());
        order.sort_by_key(|n| self.over.as_deref() == Some(&self.nodes[*n].id));
        let bays: Vec<AnyElement> = bays.into_iter().map(|n| self.bay(n, &rects[n], &ink, window, cx)).collect();
        let runs = z > LEGIBLE && order.iter().filter(|n| self.nodes[**n].life() == Life::Working).count() <= LIGHTS;
        let cards: Vec<AnyElement> = order.into_iter().map(|n| self.card(n, &rects[n], runs, &ink, window, cx)).collect();
        let (this, place) = (cx.entity(), self.place.clone());
        let ground = canvas(
            move |bounds, window, _| {
                if place.get() != bounds {
                    place.set(bounds);
                    window.request_animation_frame();
                }
            },
            move |bounds, _, window, _| {
                let on = this.clone();
                window.on_mouse_event(move |e: &MouseMoveEvent, phase, _, cx| {
                    if phase == DispatchPhase::Capture && on.read(cx).drag.is_some() {
                        on.update(cx, |t, cx| if e.pressed_button.is_some() { t.drags(e.position, cx) } else { t.drag = None; cx.notify() });
                    }
                });
                window.on_mouse_event(move |_: &MouseUpEvent, phase, _, cx| {
                    if phase == DispatchPhase::Capture && this.read(cx).drag.is_some() {
                        this.update(cx, |t, cx| { t.drag = None; cx.notify() });
                    }
                });
                window.with_content_mask(Some(ContentMask { bounds, ..Default::default() }), |window| grid(bounds, eye, &ink, window));
            },
        )
        .absolute()
        .inset_0();
        let points = !self.page;
        let joined = canvas(|_, _, _| {}, move |bounds, _, window, _| {
            let at = |p: Pt| { let p = eye.screen(p); bounds.origin + point(raw(p.0), raw(p.1)) };
            window.with_content_mask(Some(ContentMask { bounds, ..Default::default() }), |window| {
                for l in &lines {
                    draw_path(&l.points, 10., z, (l.thick * z).max(0.5), l.dash, l.tone, &at, window);
                    if points {
                        tip(&l.points, l.thick, z, l.tone, &at, window);
                    }
                }
            });
        })
        .absolute()
        .inset_0();
        // The map is for what is out of sight. With all of it in view it would only lie over some.
        let beyond = |a: &[f32; 4]| {
            let (p, q) = (eye.screen((a[0], a[1])), eye.screen((a[2], a[3])));
            p.0 < -1. || p.1 < -1. || q.0 > wide + 1. || q.1 > tall + 1.
        };
        let map = self.around().filter(|a| self.page && !ui::narrow() && beyond(a)).map(|a| {
            let tones: Vec<(Rect, Hsla)> = rects.iter().zip(&self.nodes).map(|(r, n)| {
                let tone = match n.life() {
                    Life::Asking => c.warning,
                    Life::Failed => c.destructive,
                    _ if n.holds() => c.foreground.opacity(0.08),
                    _ => n.tone.unwrap_or(ink.edge),
                };
                (*r, tone)
            }).collect();
            let (p, q) = (eye.flow((0., 0.)), eye.flow((wide, tall)));
            let r = [a[0].min(p.0), a[1].min(p.1), a[2].max(q.0), a[3].max(q.1)];
            let scale = ((r[2] - r[0]) / (MAP.0 - 12.)).max((r[3] - r[1]) / (MAP.1 - 12.)).max(0.01);
            let off = (r[0] - (MAP.0 * scale - (r[2] - r[0])) / 2., r[1] - (MAP.1 * scale - (r[3] - r[1])) / 2.);
            let look = c.primary;
            let held = self.map.clone();
            let press = cx.listener(move |t, e: &MouseDownEvent, _, cx| {
                cx.stop_propagation();
                (t.drag, t.panned) = (Some(Drag::Map { scale, off }), true);
                t.drags(e.position, cx);
            });
            div().absolute().right(theme::px(14.)).bottom(theme::px(14.)).w(raw(MAP.0)).h(raw(MAP.1)).rounded(theme::px(12.)).bg(c.card.opacity(0.9)).shadow(ui::shadow_card(&c)).overflow_hidden().occlude().cursor(CursorStyle::OpenHand).on_mouse_down(MouseButton::Left, press).child(
                canvas(move |bounds, _, _| held.set(bounds), move |bounds, _, window, _| {
                    let at = |p: Pt| bounds.origin + point(raw((p.0 - off.0) / scale), raw((p.1 - off.1) / scale));
                    for (r, tone) in &tones {
                        window.paint_quad(fill(Bounds::from_corners(at((r.x, r.y)), at((r.x + r.w, r.y + r.h))), *tone).corner_radii(raw(2.)));
                    }
                    window.paint_quad(fill(Bounds::from_corners(at(p), at(q)), look.opacity(0.08)).corner_radii(raw(4.)));
                }).size_full(),
            )
        });
        // What only the pointer brings out is there for the keyboard too, once that is in it.
        let entered = press::entered(CONTEXT, window);
        let act = |id: &'static str, glyph: Glyph, tip: &'static str| key(id, glyph, tip).dim(if self.page && ui::narrow() { Dim::Md } else { Dim::Sm });
        let keys = row()
            .absolute()
            .left(theme::px(if self.page { 14. } else { 8. }))
            .bottom(theme::px(if self.page { 14. } else { 8. }) + raw(self.foot))
            .p(theme::px(3.))
            .gap(theme::px(1.))
            .rounded(theme::px(12.))
            .bg(c.card.opacity(0.92))
            .shadow(ui::shadow_card(&c))
            .occlude()
            .when(!self.page && !entered, |d| d.opacity(ui::resting()).group_hover("flow", |s| s.opacity(1.)))
            .child(act("flow-out", i!("minus"), "Zoom out (\u{2212})").on_click(cx.listener(|t, _, _, cx| t.nearer(1. / 1.3, cx))))
            .child(div().min_w(theme::px(38.)).text_center().text_size(theme::px(11.5)).text_color(c.muted_fg).child(format!("{}%", (z * 100.).round())))
            .child(act("flow-in", i!("plus"), "Zoom in (+)").on_click(cx.listener(|t, _, _, cx| t.nearer(1.3, cx))))
            .child(act("flow-fit", i!("maximize"), "Show all of it (0)").on_click(cx.listener(|t, _, _, cx| t.see_all(cx))));
        let focus = self.focus.get_or_insert_with(|| cx.focus_handle().tab_stop(true)).clone();
        // With no card picked it is on all of it. A card that is says so itself.
        let ring = self.picked.is_none().then(|| ui::ring_in(&c));
        let page = self.page;
        div()
            .id("flow")
            .role(Role::Group)
            .aria_label("Chart. The arrows go from card to card")
            .key_context(press::named(CONTEXT))
            .track_focus(&focus)
            .when_some(ring, |d, ring| d.focus_visible(move |s| s.shadow(ring)))
            // One among other things on a page leaves the caret where it is when it is pressed.
            .when(!page, |d| d.on_any_mouse_down(|_, window, _| window.prevent_default()))
            .group("flow")
            .relative()
            .size_full()
            .overflow_hidden()
            .bg(ink.canvas)
            .cursor(if matches!(self.drag, Some(Drag::Pan { .. })) { CursorStyle::ClosedHand } else { CursorStyle::OpenHand })
            .on_mouse_down(MouseButton::Left, cx.listener(|t, e: &MouseDownEvent, _, cx| {
                let at = t.here(e.position);
                (t.drag, t.panned) = (Some(Drag::Pan { from: at, at }), false);
                cx.notify();
            }))
            // A press on nothing lets go of what was picked. Pulling it along does not.
            .on_click(cx.listener(|t, e: &ClickEvent, _, cx| {
                // Enter was for the card, and has been answered.
                if !t.panned && !matches!(e, ClickEvent::Keyboard(_)) {
                    t.let_go(cx);
                }
            }))
            .on_key_down(cx.listener(|t, e: &KeyDownEvent, window, cx| {
                let key = e.keystroke.key.as_str();
                if key == "escape" && t.picked.is_some() {
                    cx.stop_propagation();
                    return t.let_go(cx);
                }
                let Some(focus) = t.focus.clone() else { return };
                let own = focus.is_focused(window);
                if own
                    && float::menu_key(&e.keystroke)
                    && let Some((id, hands)) = t.picked.clone().zip(t.hands.clone())
                {
                    cx.stop_propagation();
                    let seat = t.seat.get();
                    return window.defer(cx, move |window, cx| float::menu_by_key(seat, Rc::new(move |menu, window, cx| (hands.offer)(&id, menu, window, cx)), window, cx));
                }
                // Typed with Shift on some keyboards, and a chord is somebody else's.
                let m = e.keystroke.modifiers;
                if own && !(m.control || m.alt || m.platform) && matches!(key, "=" | "+" | "-" | "0") {
                    cx.stop_propagation();
                    return match key {
                        "0" => t.see_all(cx),
                        "-" => t.nearer(1. / 1.3, cx),
                        _ => t.nearer(1.3, cx),
                    };
                }
                if m.modified() {
                    return;
                }
                let way = match key {
                    "left" => (-1., 0.),
                    "right" => (1., 0.),
                    "up" => (0., -1.),
                    "down" => (0., 1.),
                    // A card that has the keyboard itself is pressed by it.
                    "enter" if own => {
                        if let Some((id, hands)) = t.picked.clone().zip(t.hands.clone()) {
                            cx.stop_propagation();
                            (hands.open)(&id, window, cx);
                        }
                        return;
                    }
                    _ => return,
                };
                cx.stop_propagation();
                window.focus(&focus, cx);
                t.walk(way, cx);
            }))
            .on_scroll(cx.listener(|t, e: &ScrollEvent, _, cx| {
                let by = crate::wheel::whole(e);
                let near = e.modifiers.control || e.modifiers.platform;
                if e.source == ScrollSource::Touch && t.page {
                    (t.eye.x, t.eye.y) = (t.eye.x + f32::from(by.x), t.eye.y + f32::from(by.y));
                } else if t.page || near {
                    let at = t.here(e.position);
                    t.eye = t.eye.zoomed(at, t.eye.zoom * 2f32.powf(f32::from(by.y) * 0.002).clamp(0.25, 4.));
                } else {
                    // The page it stands in goes on.
                    return;
                }
                (t.steered, t.going) = (true, None);
                cx.stop_propagation();
                cx.notify();
            }))
            .on_pinch(cx.listener(|t, e: &PinchEvent, _, cx| {
                t.eye = t.eye.zoomed(t.here(e.position), t.eye.zoom * (1. + e.delta));
                (t.steered, t.going) = (true, None);
                cx.notify();
            }))
            .child(div().absolute().inset_0().when(!self.fitted, |d| d.opacity(0.)).child(ground).children(bays).child(joined).children(labels).children(cards))
            .children(map)
            .child(keys)
    }
}

/// A flowchart among other things on a page: as tall as it needs to be, up to a point.
#[derive(IntoElement)]
pub struct Chart {
    id: ElementId,
    nodes: Vec<Node>,
    edges: Vec<Edge>,
    down: bool,
}

pub fn chart(id: &str, nodes: Vec<Node>, edges: Vec<Edge>, down: bool) -> Chart {
    Chart { id: ElementId::Name(format!("{id}-flow").into()), nodes, edges, down }
}

impl RenderOnce for Chart {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let flow = window.use_keyed_state(self.id, cx, |window, _| Flow::new(false, window));
        let (nodes, edges, down) = (self.nodes, self.edges, self.down);
        let tall = flow.update(cx, |f, cx| {
            f.show(nodes, edges, down, None, None, cx);
            let width = f.size().0;
            f.tall(if width > 2. { width } else { 680. })
        });
        div().w_full().h(raw(tall.clamp(140., 620.))).rounded(theme::px(14.)).overflow_hidden().child(flow)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    fn overlap(a: &Rect, b: &Rect) -> bool {
        a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
    }

    #[test]
    fn ranks_follow_the_arrows_and_nothing_overlaps() {
        let sizes = vec![(100., 40.), (160., 80.), (90., 40.), (120., 60.)];
        for down in [true, false] {
            let (r, (w, h), back) = layout(&sizes, &[(0, 1), (0, 2), (1, 3), (2, 3)], down);
            let along = |i: usize| if down { r[i].y } else { r[i].x };
            assert!(along(0) < along(1) && along(1) < along(3) && along(2) < along(3));
            for a in 0..4 {
                assert!(r[a].x >= 0. && r[a].x + r[a].w <= w + 0.1 && r[a].y + r[a].h <= h + 0.1);
                for b in a + 1..4 {
                    assert!(!overlap(&r[a], &r[b]));
                }
            }
            assert!(back.iter().all(|b| !b));
        }
    }

    #[test]
    fn a_loop_goes_back_and_keeps_its_ranks() {
        let (r, _, back) = layout(&[(100., 40.); 3], &[(0, 1), (1, 2), (2, 1)], true);
        assert_eq!(back, [false, false, true]);
        assert!(r[1].y < r[2].y);
        assert_eq!(layout(&[], &[], true).0.len(), 0);
    }

    /// A page that shows a chart, or something else in its place.
    struct Page {
        flow: Entity<Flow>,
        shown: bool,
    }
    impl Render for Page {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            div().size_full().when(self.shown, |d| d.child(self.flow.clone()))
        }
    }

    #[gpui_kit::test]
    fn a_card_that_was_put_away_under_the_pointer_does_not_come_back_raised(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::pretend(Default::default(), cx);
            theme::apply(None, cx);
        });
        let (page, cx) = cx.add_window_view(|window, cx| {
            let flow = cx.new(|_| Flow::new(true, window));
            flow.update(cx, |flow, cx| flow.show(vec![Node { id: "a".into(), label: "One".into(), ..Default::default() }], Vec::new(), true, None, None, cx));
            Page { flow, shown: true }
        });
        fn settle(cx: &mut gpui_kit::VisualTestContext) {
            for _ in 0..4 {
                cx.run_until_parked();
                cx.update(|window, cx| window.simulate_next_frame(cx));
            }
            cx.run_until_parked();
        }
        let over = |cx: &mut gpui_kit::VisualTestContext| page.read_with(cx, |page, cx| page.flow.read(cx).over.clone());
        settle(cx);
        let card = cx.debug_bounds("card a").expect("the card is drawn");
        cx.simulate_mouse_move(card.center(), None, Modifiers::default());
        settle(cx);
        assert_eq!(over(cx).as_deref(), Some("a"));
        for shown in [false, true] {
            page.update(cx, |page, cx| {
                page.shown = shown;
                cx.notify();
            });
            settle(cx);
            cx.simulate_mouse_move(point(raw(1.), raw(1.)), None, Modifiers::default());
            settle(cx);
        }
        assert_eq!(over(cx), None);
    }

    #[gpui_kit::test]
    fn the_arrows_go_from_card_to_card_and_escape_lets_go(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::pretend(Default::default(), cx);
            theme::apply(None, cx);
        });
        // On a page of its own, and as one of several things on another.
        for alone in [true, false] {
            let (page, cx) = cx.add_window_view(move |window, cx| {
                let flow = cx.new(|_| Flow::new(alone, window));
                let node = |id: &str| Node { id: id.into(), label: id.into(), ..Default::default() };
                flow.update(cx, |flow, cx| flow.show(vec![node("a"), node("b")], vec![Edge { from: "a".into(), to: "b".into(), ..Default::default() }], true, None, None, cx));
                Page { flow, shown: true }
            });
            cx.run_until_parked();
            page.update_in(cx, |page, window, cx| {
                let focus = page.flow.read(cx).focus.clone().expect("it is drawn");
                window.focus(&focus, cx);
            });
            cx.run_until_parked();
            let picked = |cx: &mut gpui_kit::VisualTestContext| page.read_with(cx, |page, cx| page.flow.read(cx).picked.clone());
            cx.simulate_keystrokes("down");
            assert_eq!(picked(cx).as_deref(), Some("a"));
            cx.simulate_keystrokes("down down space");
            cx.simulate_event(KeyUpEvent { keystroke: Keystroke::parse("space").unwrap() });
            assert_eq!(picked(cx).as_deref(), Some("b"), "a key that comes up is no press beside the cards");
            cx.simulate_keystrokes("escape");
            assert_eq!(picked(cx), None);
        }
    }

    #[test]
    fn a_card_is_brought_into_view_and_no_further() {
        let (eye, room) = (Eye { x: 0., y: 0., zoom: 1. }, (800., 600.));
        let at = |x: f32, y: f32| Rect { x, y, w: 200., h: 100. };
        assert_eq!(brought(eye, &at(300., 200.), room, 0.), eye, "one that is seen moves nothing");
        assert_eq!(brought(eye, &at(-50., 200.), room, 0.).x, 50. + AIR);
        assert_eq!(brought(eye, &at(300., 700.), room, 0.).y, 600. - AIR - 800.);
        // What lies over the foot is not room to see it in.
        assert_eq!(brought(eye, &at(300., 450.), room, 150.).y, 450. - AIR - 550.);
    }

    #[test]
    fn an_arrow_goes_to_the_nearest_card_that_way() {
        // A thread with a subagent hanging under it, another under both, and one in the next column.
        let all = [(0., 0., 284.), (22., 120., 262.), (0., 240., 284.), (300., 20., 284.)].map(|(x, y, w)| Rect { x, y, w, h: 100. });
        let go = |from: usize, way: Pt| towards(&all[from], all.iter().copied().enumerate().filter(|(n, _)| *n != from), way);
        assert_eq!(go(0, (0., 1.)), Some(1));
        assert_eq!(go(1, (0., 1.)), Some(2));
        assert_eq!(go(0, (1., 0.)), Some(3), "not the one that hangs under it, a little further in");
        assert_eq!(go(3, (-1., 0.)), Some(0));
        assert_eq!(go(0, (0., -1.)), None);
    }

    #[test]
    fn a_page_opens_on_all_of_it_or_on_its_top_where_that_could_not_be_read() {
        let small = opening([0., 0., 600., 400.], (1_200., 800.));
        assert_eq!(small, Eye::fitting([0., 0., 600., 400.], (1_200., 800.), 0.06, 1.));
        // Too tall: its top is under the edge, in the middle, and as large as it can be read.
        let tall = opening([0., 0., 640., 4_000.], (1_200., 800.));
        assert!(tall.zoom >= READ && tall.y == AIR, "{tall:?}");
        assert!((tall.x - (1_200. - 640. * tall.zoom) / 2.).abs() < 0.01, "{tall:?}");
        // Too wide as well: from its left edge.
        let huge = opening([0., 0., 9_000., 4_000.], (1_200., 800.));
        assert_eq!((huge.zoom, huge.x, huge.y), (READ, AIR, AIR));
        // A phone shows a bay as wide as the page.
        let phone = opening([0., 0., 312., 2_000.], (390., 700.));
        assert_eq!(phone.zoom, 1.);
    }
}
