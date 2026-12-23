//! The app's one flowchart: cards joined by lines, on the canvas the signal builder draws on. The thread
//! graph is one, and so is every flowchart an agent draws. It is looked over, brought nearer and
//! moved about the way a signal is, but what is in it belongs to whoever shows it.

use crate::{
    builder::{
        canvas::{Eye, LEGIBLE, beam, draw_path, grid, inward, measure_here, tip},
        ink::Ink,
        meta::{Face, HANDLE, HEAD_PAD, NODE_W, PILL_GAP, PILL_H, Pt, TITLE_LINE},
        scene::Words,
        wires::{self, Side},
    },
    i,
    motion::{self, MORPH},
    theme::{self, FONT, MONO, colors, mix},
    ui::{self, Dim, Glyph, col, key, row},
};
use gpui_kit::{prelude::FluentBuilder as _, px as raw, *};
use std::{cell::Cell, collections::HashMap, rc::Rc};
use web_time::Instant;

/// What the thing a card stands for is doing.
#[derive(Clone, Copy, Default, PartialEq, Debug)]
pub enum Life {
    #[default]
    None,
    Working,
    Asking,
    Failed,
}

#[derive(Clone, Default, PartialEq)]
pub struct Node {
    pub id: String,
    pub label: String,
    pub text: String,
    pub items: Vec<String>,
    pub glyph: Option<Glyph>,
    pub tone: Option<Hsla>,
    /// "box", "round", "diamond" or "circle".
    pub shape: String,
    /// What kind of thing it is, over its name.
    pub kind: String,
    pub life: Life,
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

const RANK_GAP: f32 = 56.;
const NODE_GAP: f32 = 28.;
const SAID: f32 = 15.;
const ROUND: f32 = 14.;
const MAP: Pt = (150., 96.);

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

type Pick = Rc<dyn Fn(&str, &ClickEvent, &mut Window, &mut App)>;

enum Drag {
    Pan(Pt),
    Card { id: String, from: Pt, at: Pt, moved: bool },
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
    /// Where the reader has put one instead.
    moved: HashMap<String, Pt>,
    eye: Eye,
    place: Rc<Cell<Bounds<Pixels>>>,
    fitted: bool,
    /// The room it was fitted to: more or less of it is fitted again, until the reader looks round.
    fitted_to: Pt,
    /// Whether it was looked at from anywhere but where it opened.
    steered: bool,
    going: Option<Going>,
    drag: Option<Drag>,
    over: Option<String>,
    picked: Option<String>,
    pick: Option<Pick>,
    opened: Instant,
    /// It has the page to itself, so a wheel comes nearer rather than going on down the page.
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
            moved: HashMap::new(),
            eye: Eye { x: 0., y: 0., zoom: 1. },
            place: Default::default(),
            fitted: false,
            fitted_to: (0., 0.),
            steered: false,
            going: None,
            drag: None,
            over: None,
            picked: None,
            pick: None,
            opened: Instant::now(),
            page,
        }
    }

    /// What it shows from now on. `places` says where each card stands, for one who knows better than
    /// the layout here.
    pub fn show(&mut self, nodes: Vec<Node>, edges: Vec<Edge>, down: bool, places: Option<fn(&[Pt], &[(usize, usize)]) -> Vec<Rect>>, pick: Option<Pick>, cx: &mut Context<Self>) {
        self.pick = pick;
        if self.nodes == nodes && self.edges == edges && self.down == down {
            return;
        }
        let index: HashMap<&str, usize> = nodes.iter().enumerate().map(|(n, node)| (node.id.as_str(), n)).collect();
        let known: Vec<(usize, usize, usize)> = edges.iter().enumerate().filter_map(|(n, e)| Some((n, *index.get(e.from.as_str())?, *index.get(e.to.as_str())?))).collect();
        let pairs: Vec<(usize, usize)> = known.iter().map(|k| (k.1, k.2)).collect();
        self.cards = nodes.iter().cloned().map(Card::new).collect();
        let sizes: Vec<Pt> = self.cards.iter().map(|c| c.size).collect();
        let (rects, _, back) = layout(&sizes, &pairs, down);
        let shape = |f: &Self| (f.nodes.len(), f.down);
        let before = shape(self);
        self.places = places.map_or(rects, |f| f(&sizes, &pairs));
        self.links = known.into_iter().zip(back).map(|((n, a, b), back)| (n, a, b, back)).collect();
        (self.nodes, self.edges, self.down) = (nodes, edges, down);
        // Until the reader has looked round for themselves, all of it stays in view.
        if self.fitted && !self.steered && before != shape(self) {
            self.fit(380, cx);
        }
        cx.notify();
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
        let (w, h) = self.size();
        if let Some(a) = self.around().filter(|_| w > 2.) {
            let pad = if self.page { 0.16 } else { 0.05 };
            self.go(Eye::fitting(a, (w, h), pad, 1.), ms, cx);
        }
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
        match &mut self.drag {
            Some(Drag::Pan(at)) => {
                (self.eye.x, self.eye.y) = (self.eye.x + here.0 - at.0, self.eye.y + here.1 - at.1);
                *at = here;
                (self.steered, self.going) = (true, None);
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

    /// Where each card is drawn now: one that was put elsewhere is on its way there.
    fn drawn(&self, window: &mut Window, cx: &mut App) -> Vec<Rect> {
        let held = match &self.drag { Some(Drag::Card { id, .. }) => Some(id.as_str()), _ => None };
        self.places.iter().zip(&self.nodes).map(|(r, n)| {
            let (x, y) = self.moved.get(&n.id).copied().unwrap_or((r.x, r.y));
            let feel = if held == Some(&n.id) { motion::AT_ONCE } else { MORPH };
            let at = |axis: &str, to: f32, window: &mut Window, cx: &mut App| motion::follow(SharedString::from(format!("flow-{axis}-{}", n.id)), to, feel, window, cx);
            Rect { x: at("x", x, window, cx), y: at("y", y, window, cx), ..*r }
        }).collect()
    }

    /// How far the nth card has come in since it was opened.
    fn arrived(&self, nth: usize) -> f32 {
        if motion::calm() {
            return 1.;
        }
        ui::ease_out(((self.opened.elapsed().as_secs_f32() * 1000. - nth.min(24) as f32 * 40.) / 420.).clamp(0., 1.))
    }

    fn card(&self, nth: usize, r: &Rect, ink: &Ink, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let card = &self.cards[nth];
        let (n, c, z) = (&card.node, ink.c, self.eye.zoom);
        let p = |v: f32| raw(v * z);
        let tone = match n.life { Life::Asking => c.warning, Life::Failed => c.destructive, _ => n.tone.unwrap_or_else(|| ink.cat(match n.shape.as_str() { "diamond" => "time", "round" | "circle" => "integration", _ => "data" })) };
        let (sx, sy) = self.eye.screen((r.x, r.y));
        let on = self.picked.as_deref() == Some(&n.id);
        let hovered = self.over.as_deref() == Some(&n.id);
        let lifted = matches!(&self.drag, Some(Drag::Card { id, moved: true, .. }) if *id == n.id);
        let warm = motion::follow(SharedString::from(format!("flow-warm-{}", n.id)), if hovered || lifted { 1. } else { 0. }, motion::QUICK, window, cx).clamp(0., 1.);
        let come = self.arrived(nth);
        let radius = match n.shape.as_str() { "round" | "circle" if card.small => r.h / 2., "diamond" => 7., _ => ROUND };
        let line = if on { if c.dark { mix(c.ring, 80., c.foreground) } else { c.primary } } else { ui::blend(mix(tone, 26., c.border), ink.line_strong, warm) };
        let shade = |y: f32, blur: f32, alpha: f32| BoxShadow::new(raw(0.), p(y), hsla(0., 0., 0., alpha)).blur_radius(p(blur)).spread_radius(p(-10.));
        let mut shadow = vec![shade(6. + 8. * warm, 16. + 14. * warm, if c.dark { 0.6 } else { 0.22 + 0.08 * warm })];
        if on {
            shadow.push(BoxShadow::new(raw(0.), raw(0.), ink.accent_soft).spread_radius(raw((3. * z).max(1.5))));
        }
        let (top, foot) = if c.dark { (14., 5.) } else { (9., 3.) };
        let lines = |words: &Words, face: Face, tall: f32, color: Hsla| {
            let (size, weight, mono) = face.font();
            col().font_family(if mono { MONO } else { FONT }).text_size(p(size)).font_weight(FontWeight(weight)).text_color(color).children(words.lines.iter().map(|l| div().h(p(tall)).line_height(p(tall)).whitespace_nowrap().overflow_hidden().when(gpui_kit::reads_rtl(l), |d| d.text_right()).child(l.clone())))
        };
        let glyph = n.glyph.map(|g| {
            let mark = svg().path(g).size(p(13.)).flex_shrink_0().text_color(tone);
            if n.life == Life::Working && !motion::calm() { motion::round(2_000, move |t| div().flex_shrink_0().opacity(0.4 + 0.6 * (t * 2. - 1.).abs()).child(mark)).into_any_element() } else { mark.into_any_element() }
        });
        let inner = if z <= LEGIBLE {
            None
        } else if card.small {
            Some(row().size_full().justify_center().gap(p(8.)).px(p(12.)).children(glyph).child(lines(&card.title, Face::Title, TITLE_LINE, c.foreground).items_center()))
        } else {
            let kind = if n.kind.is_empty() { match n.shape.as_str() { "diamond" => "Decision", "round" | "circle" => "State", _ => "Step" }.to_string() } else { n.kind.clone() };
            let state = match n.life { Life::Working => Some("working"), Life::Asking => Some("needs you"), Life::Failed => Some("failed"), Life::None => None };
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
                            .child(div().min_w_0().truncate().child(kind.to_uppercase()))
                            .children(state.map(|s| div().ml_auto().flex_shrink_0().px(p(6.)).h(p(16.)).line_height(p(16.)).rounded(p(8.)).bg(tone.opacity(0.14)).child(s))),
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
        let (enters, leaves) = (self.links.iter().any(|l| l.2 == nth), self.links.iter().any(|l| l.1 == nth));
        let (into, out) = if self.down { ((r.w / 2., 0.), (r.w / 2., r.h)) } else { ((0., r.h / 2.), (r.w, r.h / 2.)) };
        let lights = n.life == Life::Working;
        let size_ = (r.w, r.h);
        div()
            .id(SharedString::from(format!("flow-card-{}", n.id)))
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
            .when(lights, |d| d.child(beam(size_, tone, z)))
            .on_hover(cx.listener(move |this, on: &bool, _, cx| {
                if *on { this.over = Some(id.clone()) } else if this.over.as_deref() == Some(&id) { this.over = None }
                cx.notify();
            }))
            .on_mouse_down(MouseButton::Left, cx.listener({
                let name = name.clone();
                move |this, e: &MouseDownEvent, _, cx| {
                    cx.stop_propagation();
                    let at = this.here(e.position);
                    this.drag = Some(Drag::Card { id: name.clone(), from: origin, at, moved: false });
                    cx.notify();
                }
            }))
            .on_click(cx.listener(move |this, e: &ClickEvent, window, cx| {
                if this.moved.get(&name).is_some_and(|p| (p.0 - origin.0).hypot(p.1 - origin.1) > 3.) {
                    return;
                }
                this.picked = if this.picked.as_deref() == Some(&name) { None } else { Some(name.clone()) };
                if let Some(pick) = this.pick.clone() {
                    pick(&name, e, window, cx);
                }
                cx.notify();
            }))
            .into_any_element()
    }

    /// The lines, each as the points it turns at.
    fn wires(&self, rects: &[Rect]) -> Vec<(usize, Vec<Pt>)> {
        let mut lane = 0;
        let far = rects.iter().map(|r| if self.down { r.x + r.w } else { r.y + r.h }).fold(0., f32::max);
        self.links.iter().map(|&(n, a, b, back)| {
            let (f, t) = (rects[a], rects[b]);
            let points = if back {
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

impl Render for Flow {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let ink = Ink::new(&c);
        if !self.fitted && self.size().0 > 2. && !self.nodes.is_empty() {
            (self.fitted, self.opened) = (true, Instant::now());
            self.fitted_to = self.size();
            self.fit(0, cx);
        } else if self.fitted && !self.steered && (self.fitted_to.0 - self.size().0).abs().max((self.fitted_to.1 - self.size().1).abs()) > 1. {
            self.fitted_to = self.size();
            self.fit(0, cx);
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
        let rects = self.drawn(window, cx);
        let (wide, tall) = self.size();
        let eye = self.eye;
        let z = eye.zoom;
        let lines_in = self.arrived(count.min(8) + 3);
        let wires_ = self.wires(&rects);
        let busy = |id: &str| self.nodes.iter().any(|n| n.id == id && n.life == Life::Working);
        struct Line {
            points: Vec<Pt>,
            tone: Hsla,
            thick: f32,
            dash: Option<[f32; 2]>,
            lit: bool,
        }
        let lines: Vec<Line> = wires_.iter().map(|(n, points)| {
            let e = &self.edges[*n];
            let near = self.over.as_ref().is_some_and(|o| *o == e.from || *o == e.to);
            let tone = if near { c.primary } else { e.tone.unwrap_or(ink.edge) };
            Line { points: points.clone(), tone: ui::blend(ink.canvas, tone.opacity(1.), tone.a.max(0.35) * lines_in), thick: if near { 1.9 } else { 1.4 }, dash: e.dashed.then_some([5., 4.]), lit: busy(&e.to) }
        }).collect();
        let labels: Vec<AnyElement> = wires_.iter().filter(|(n, _)| !self.edges[*n].label.is_empty() && z > LEGIBLE).map(|(n, points)| {
            let e = &self.edges[*n];
            let (x, y) = eye.screen(wires::along(points, wires::long(points) / 2.));
            let p = |v: f32| raw(v * z);
            let tone = e.tone.unwrap_or(c.muted_fg);
            row().absolute().left(raw(x) - p(100.)).top(raw(y) - p(12.)).w(p(200.)).h(p(24.)).justify_center().opacity(lines_in).child(div().max_w_full().truncate().px(p(9.)).h(p(20.)).line_height(p(20.)).rounded(p(10.)).bg(mix(tone, 12., c.card)).shadow(ui::shadow_edge()).text_size(p(11.)).font_weight(FontWeight::MEDIUM).text_color(if e.tone.is_some() { tone } else { c.foreground }).child(e.label.clone())).into_any_element()
        }).collect();
        if lines.iter().any(|l| l.lit) && !motion::calm() {
            motion::pace(window, cx);
        }
        let seen = |r: &Rect| {
            let (a, b) = (eye.screen((r.x, r.y)), eye.screen((r.x + r.w, r.y + r.h)));
            wide < 2. || b.0 > -40. && b.1 > -40. && a.0 < wide + 40. && a.1 < tall + 40.
        };
        let mut order: Vec<usize> = (0..count).filter(|n| seen(&rects[*n])).collect();
        order.sort_by_key(|n| self.over.as_deref() == Some(&self.nodes[*n].id));
        let cards: Vec<AnyElement> = order.into_iter().map(|n| self.card(n, &rects[n], &ink, window, cx)).collect();
        let (this, place) = (cx.entity(), self.place.clone());
        let primary = c.primary;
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
                let at = |p: Pt| { let p = eye.screen(p); bounds.origin + point(raw(p.0), raw(p.1)) };
                window.with_content_mask(Some(ContentMask { bounds, ..Default::default() }), |window| {
                    grid(bounds, eye, &ink, window);
                    let now = crate::platform::now_ms().rem_euclid(1_600) as f32 / 1_600.;
                    for l in &lines {
                        draw_path(&l.points, 10., z, (l.thick * z).max(0.5), l.dash, l.tone, &at, window);
                        tip(&l.points, l.thick, z, l.tone, &at, window);
                        if l.lit && !motion::calm() {
                            let long = wires::long(&l.points);
                            let from = now * long * 1.15;
                            let part = wires::piece(&l.points, (from - long * 0.15).max(0.), from.min(long));
                            draw_path(&part, 10., z, (7. * z).max(3.), None, primary.opacity(0.16), &at, window);
                            draw_path(&part, 10., z, (2.6 * z).max(1.4), None, primary, &at, window);
                        }
                    }
                });
            },
        )
        .absolute()
        .inset_0();
        let around = self.around();
        let map = (self.page && count > 6).then(|| around).flatten().map(|a| {
            let tones: Vec<(Rect, Hsla)> = rects.iter().zip(&self.nodes).map(|(r, n)| (*r, n.tone.unwrap_or(ink.edge))).collect();
            let (p, q) = (eye.flow((0., 0.)), eye.flow((wide, tall)));
            let r = [a[0].min(p.0), a[1].min(p.1), a[2].max(q.0), a[3].max(q.1)];
            let scale = ((r[2] - r[0]) / (MAP.0 - 12.)).max((r[3] - r[1]) / (MAP.1 - 12.)).max(0.01);
            let off = (r[0] - (MAP.0 * scale - (r[2] - r[0])) / 2., r[1] - (MAP.1 * scale - (r[3] - r[1])) / 2.);
            let look = c.primary;
            div().absolute().right(theme::px(14.)).bottom(theme::px(14.)).w(raw(MAP.0)).h(raw(MAP.1)).rounded(theme::px(12.)).bg(c.card.opacity(0.9)).shadow(ui::shadow_card(&c)).overflow_hidden().occlude().child(
                canvas(|_, _, _| {}, move |bounds, _, window, _| {
                    let at = |p: Pt| bounds.origin + point(raw((p.0 - off.0) / scale), raw((p.1 - off.1) / scale));
                    for (r, tone) in &tones {
                        window.paint_quad(fill(Bounds::from_corners(at((r.x, r.y)), at((r.x + r.w, r.y + r.h))), *tone).corner_radii(raw(2.)));
                    }
                    window.paint_quad(fill(Bounds::from_corners(at(p), at(q)), look.opacity(0.08)).corner_radii(raw(4.)));
                }).size_full(),
            )
        });
        let act = |id: &'static str, glyph: Glyph, tip: &'static str| key(id, glyph, tip).dim(Dim::Sm);
        let keys = row()
            .absolute()
            .left(theme::px(if self.page { 14. } else { 8. }))
            .bottom(theme::px(if self.page { 14. } else { 8. }))
            .p(theme::px(3.))
            .gap(theme::px(1.))
            .rounded(theme::px(12.))
            .bg(c.card.opacity(0.92))
            .shadow(ui::shadow_card(&c))
            .occlude()
            .when(!self.page, |d| d.opacity(ui::resting()).group_hover("flow", |s| s.opacity(1.)))
            .child(act("flow-out", i!("minus"), "Zoom out").on_click(cx.listener(|t, _, _, cx| t.nearer(1. / 1.3, cx))))
            .child(div().min_w(theme::px(38.)).text_center().text_size(theme::px(11.5)).text_color(c.muted_fg).child(format!("{}%", (z * 100.).round())))
            .child(act("flow-in", i!("plus"), "Zoom in").on_click(cx.listener(|t, _, _, cx| t.nearer(1.3, cx))))
            .child(act("flow-fit", i!("maximize"), "Show all of it").on_click(cx.listener(|t, _, _, cx| {
                t.steered = false;
                t.moved.clear();
                t.fit(320, cx);
            })));
        div()
            .id("flow")
            .group("flow")
            .relative()
            .size_full()
            .overflow_hidden()
            .bg(ink.canvas)
            .cursor(if matches!(self.drag, Some(Drag::Pan(_))) { CursorStyle::ClosedHand } else { CursorStyle::OpenHand })
            .on_mouse_down(MouseButton::Left, cx.listener(|t, e: &MouseDownEvent, _, cx| {
                t.drag = Some(Drag::Pan(t.here(e.position)));
                t.picked = None;
                cx.notify();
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
            .child(div().absolute().inset_0().when(!self.fitted, |d| d.opacity(0.)).child(ground).children(labels).children(cards))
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
}
