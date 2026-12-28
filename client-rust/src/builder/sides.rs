//! How the panels stand beside the canvas: groups of tabs in splits. The canvas is one of them, and
//! the only one that cannot be closed.

use super::state::Panel;

/// What a tab shows. Nothing is the canvas.
pub type Slot = Option<Panel>;

pub struct Group {
    pub id: u64,
    pub slots: Vec<Slot>,
    pub active: usize,
}

pub enum Node {
    Group(u64),
    Split { row: bool, ratio: f32, a: Box<Node>, b: Box<Node> },
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Edge {
    Left,
    Right,
    Top,
    Bottom,
}

pub struct Sides {
    pub root: Node,
    pub groups: Vec<Group>,
    pub focused: u64,
    next: u64,
}

impl Sides {
    pub fn new() -> Self {
        Self { root: Node::Group(0), groups: vec![Group { id: 0, slots: vec![None], active: 0 }], focused: 0, next: 1 }
    }
    pub fn group(&self, id: u64) -> Option<&Group> {
        self.groups.iter().find(|g| g.id == id)
    }
    fn holder(&mut self, slot: Slot) -> Option<&mut Group> {
        self.groups.iter_mut().find(|g| g.slots.contains(&slot))
    }
    pub fn is_open(&self, panel: Panel) -> bool {
        self.groups.iter().any(|g| g.slots.contains(&Some(panel)))
    }

    /// Whether it has a card to itself.
    pub fn alone(&self, panel: Panel) -> bool {
        self.groups.len() > 1 && self.groups.iter().any(|g| g.slots == [Some(panel)])
    }
    /// Whether anything stands beside the canvas.
    pub fn cards(&self) -> bool {
        self.groups.len() > 1
    }

    /// Show a panel: where it is, else with the panels there are, else in a column of its own that
    /// takes this much of the width. `narrow` has one group for everything.
    pub fn open(&mut self, panel: Panel, part: f32, narrow: bool) {
        let slot = Some(panel);
        if self.holder(slot).is_none() {
            let home = if narrow {
                self.groups.iter().find(|g| g.slots.contains(&None)).map(|g| g.id)
            } else {
                let holds = |g: &&Group| g.slots.iter().any(Option::is_some);
                self.groups.iter().filter(holds).find(|g| g.id == self.focused).or_else(|| self.groups.iter().find(holds)).map(|g| g.id)
            };
            match home.and_then(|id| self.groups.iter_mut().find(|g| g.id == id)) {
                Some(g) => g.slots.push(slot),
                None => {
                    let id = self.mint(slot);
                    let old = std::mem::replace(&mut self.root, Node::Group(id));
                    self.root = Node::Split { row: true, ratio: 1. - part, a: Box::new(old), b: Box::new(Node::Group(id)) };
                }
            }
        }
        self.front(slot);
    }
    pub fn front(&mut self, slot: Slot) {
        if let Some(g) = self.holder(slot) {
            g.active = g.slots.iter().position(|s| *s == slot).unwrap_or(0);
            self.focused = g.id;
        }
    }
    pub fn close(&mut self, panel: Panel) {
        self.take(Some(panel));
        self.prune();
    }
    fn mint(&mut self, slot: Slot) -> u64 {
        let id = self.next;
        self.next += 1;
        self.groups.push(Group { id, slots: vec![slot], active: 0 });
        id
    }
    fn take(&mut self, slot: Slot) {
        if let Some(g) = self.holder(slot) {
            let at = g.slots.iter().position(|s| *s == slot).unwrap_or(0);
            g.slots.remove(at);
            if g.active > at || g.active >= g.slots.len() {
                g.active = g.active.saturating_sub(1);
            }
        }
    }
    fn prune(&mut self) {
        for id in self.groups.iter().filter(|g| g.slots.is_empty()).map(|g| g.id).collect::<Vec<_>>() {
            self.groups.retain(|g| g.id != id);
            remove(&mut self.root, id);
        }
        if self.group(self.focused).is_none() {
            self.focused = self.groups[0].id;
        }
    }
    /// Put a tab before another, or at the end.
    pub fn into_group(&mut self, slot: Slot, group: u64, before: usize) {
        let from = self.group(group).and_then(|g| g.slots.iter().position(|s| *s == slot));
        self.take(slot);
        if let Some(g) = self.groups.iter_mut().find(|g| g.id == group) {
            let at = if from.is_some_and(|f| f < before) { before - 1 } else { before }.min(g.slots.len());
            g.slots.insert(at, slot);
            g.active = at;
            self.focused = group;
        }
        self.prune();
    }
    /// Give a tab a group of its own beside another.
    pub fn beside(&mut self, slot: Slot, group: u64, edge: Edge) {
        if self.group(group).is_none_or(|g| g.slots == [slot]) {
            return;
        }
        self.take(slot);
        let id = self.mint(slot);
        split(&mut self.root, group, id, edge);
        self.focused = id;
        self.prune();
    }
    /// Everything as tabs of one group, for a window with no room beside.
    pub fn stack(&mut self) {
        if self.groups.len() < 2 {
            return;
        }
        let front = self.group(self.focused).and_then(|g| g.slots.get(g.active).copied()).flatten();
        let mut slots: Vec<Slot> = vec![None];
        slots.extend(self.groups.iter().flat_map(|g| g.slots.iter().copied()).filter(Option::is_some));
        let active = slots.iter().position(|s| *s == front).unwrap_or(0);
        (self.root, self.focused) = (Node::Group(0), 0);
        self.groups = vec![Group { id: 0, slots, active }];
    }
    /// The canvas by itself again with the panels in a column, when there is room once more.
    pub fn unstack(&mut self, part: f32) {
        if self.groups.len() != 1 || self.groups[0].slots.len() < 2 {
            return;
        }
        let g = &mut self.groups[0];
        let front = g.slots[g.active];
        let panels: Vec<Panel> = g.slots.drain(..).flatten().collect();
        (g.slots, g.active) = (vec![None], 0);
        for p in panels {
            self.open(p, part, false);
        }
        self.front(front);
    }
    /// Give a group more of the room it shares with what is beside it, or less.
    pub fn grow(&mut self, group: u64, by: f32) {
        grown(&mut self.root, group, by);
    }
    pub fn resize(&mut self, path: &[bool], to: f32) {
        let mut node = &mut self.root;
        for step in path {
            let Node::Split { a, b, .. } = node else { return };
            node = if *step { b } else { a };
        }
        if let Node::Split { ratio, .. } = node {
            *ratio = to.clamp(0.12, 0.88);
        }
    }
}

fn split(node: &mut Node, target: u64, new: u64, edge: Edge) -> bool {
    match node {
        Node::Group(id) if *id == target => {
            let (old, new) = (Box::new(Node::Group(target)), Box::new(Node::Group(new)));
            let (a, b) = if matches!(edge, Edge::Left | Edge::Top) { (new, old) } else { (old, new) };
            *node = Node::Split { row: matches!(edge, Edge::Left | Edge::Right), ratio: 0.5, a, b };
            true
        }
        Node::Group(_) => false,
        Node::Split { a, b, .. } => split(a, target, new, edge) || split(b, target, new, edge),
    }
}

fn grown(node: &mut Node, target: u64, by: f32) -> bool {
    let is = |n: &Node| matches!(n, Node::Group(id) if *id == target);
    let Node::Split { ratio, a, b, .. } = node else { return false };
    if is(a) || is(b) {
        *ratio = (*ratio + if is(a) { by } else { -by }).clamp(0.12, 0.88);
        return true;
    }
    grown(a, target, by) || grown(b, target, by)
}

/// Take a group out; what was beside it fills the room.
fn remove(node: &mut Node, target: u64) {
    let is = |n: &Node| matches!(n, Node::Group(id) if *id == target);
    if let Node::Split { a, b, .. } = node {
        if is(a) || is(b) {
            let kept = std::mem::replace(if is(a) { &mut **b } else { &mut **a }, Node::Group(target));
            *node = kept;
        } else {
            remove(a, target);
            remove(b, target);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    fn shape(n: &Node, s: &Sides) -> String {
        match n {
            Node::Group(id) => s.group(*id).unwrap().slots.iter().map(|s| s.map_or("Canvas".into(), |p| format!("{p:?}"))).collect::<Vec<_>>().join("+"),
            Node::Split { row, a, b, .. } => format!("({} {} {})", shape(a, s), if *row { "|" } else { "/" }, shape(b, s)),
        }
    }

    #[test]
    fn the_first_panel_makes_a_column_and_the_rest_join_it() {
        let mut s = Sides::new();
        s.open(Panel::Node, 0.3, false);
        s.open(Panel::Assistant, 0.3, false);
        assert_eq!(shape(&s.root, &s), "(Canvas | Node+Assistant)");
        s.front(None);
        s.open(Panel::Node, 0.3, false);
        assert_eq!(s.group(s.focused).unwrap().active, 0, "one that is open is only brought forward");
        s.close(Panel::Node);
        s.close(Panel::Assistant);
        assert_eq!((shape(&s.root, &s), s.focused), ("Canvas".into(), 0));
    }

    #[test]
    fn a_tab_is_dropped_beside_and_back_among_others() {
        let mut s = Sides::new();
        s.open(Panel::Runs, 0.3, false);
        s.open(Panel::State, 0.3, false);
        let group = s.focused;
        s.beside(Some(Panel::State), group, Edge::Bottom);
        assert_eq!(shape(&s.root, &s), "(Canvas | (Runs / State))");
        s.into_group(Some(Panel::State), group, 0);
        assert_eq!(shape(&s.root, &s), "(Canvas | State+Runs)");
        s.beside(Some(Panel::State), 0, Edge::Left);
        s.beside(Some(Panel::Runs), group, Edge::Left);
        assert_eq!(shape(&s.root, &s), "((State | Canvas) | Runs)", "one that is alone stays where it is");
    }

    #[test]
    fn a_panel_grows_out_of_what_is_beside_it() {
        let mut s = Sides::new();
        s.open(Panel::Runs, 0.3, false);
        let group = s.focused;
        let ratio = |s: &Sides| if let Node::Split { ratio, .. } = &s.root { *ratio } else { 1. };
        s.grow(group, 0.1);
        assert!((ratio(&s) - 0.6).abs() < 0.001, "the canvas is the first of the two and gives it");
        s.grow(0, 0.5);
        assert_eq!(ratio(&s), 0.88);
        s.beside(Some(Panel::Runs), group, Edge::Top);
        s.open(Panel::State, 0.3, false);
        s.beside(Some(Panel::State), group, Edge::Bottom);
        s.grow(group, 0.1);
        assert_eq!(ratio(&s), 0.88, "only the one it shares its room with");
    }

    #[test]
    fn a_small_window_has_them_all_as_tabs() {
        let mut s = Sides::new();
        s.open(Panel::Runs, 0.3, false);
        s.stack();
        assert_eq!((shape(&s.root, &s), s.groups[0].active), ("Canvas+Runs".into(), 1));
        s.open(Panel::State, 0.3, true);
        assert_eq!(shape(&s.root, &s), "Canvas+Runs+State");
        s.unstack(0.3);
        assert_eq!(shape(&s.root, &s), "(Canvas | Runs+State)");
    }
}
