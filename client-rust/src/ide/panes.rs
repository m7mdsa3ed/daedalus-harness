//! How the source control panes are arranged: a grid of groups, each a run of tabs, and a column of
//! its own at the left for the places. It is the reader's, and kept on this device.

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Pane {
    Locations,
    History,
    Files,
    Diff,
}

pub const ALL: [Pane; 4] = [Pane::Locations, Pane::History, Pane::Files, Pane::Diff];

impl Pane {
    pub fn glyph(self) -> crate::ui::Glyph {
        match self {
            Pane::Locations => crate::i!("git-branch"),
            Pane::History => crate::i!("history"),
            Pane::Files => crate::i!("file-diff"),
            Pane::Diff => crate::i!("git-compare"),
        }
    }

    pub fn title(self) -> &'static str {
        match self {
            Pane::Locations => "Locations",
            Pane::History => "History",
            Pane::Files => "Files",
            Pane::Diff => "Diff",
        }
    }
}

/// Where a pane can be put beside another, and what a menu calls that. The same as dropping it there.
pub const ZONES: [(Zone, &str, crate::ui::Glyph); 5] = [
    (Zone::Into, "As a tab beside it", crate::i!("layers")),
    (Zone::Left, "To its left", crate::i!("panel-left")),
    (Zone::Right, "To its right", crate::i!("panel-right")),
    (Zone::Above, "Above it", crate::i!("panel-top")),
    (Zone::Below, "Below it", crate::i!("panel-bottom")),
];

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Zone {
    Into,
    Left,
    Right,
    Above,
    Below,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Node {
    Group { panes: Vec<Pane>, front: usize },
    /// `ratio` is the first one's share. Without one, a column is as wide and the history as tall as
    /// they were drawn to be.
    Split { row: bool, ratio: Option<f32>, a: Box<Node>, b: Box<Node> },
}

fn group(pane: Pane) -> Node {
    Node::Group { panes: vec![pane], front: 0 }
}

impl Node {
    fn holds(&self, pane: Pane) -> bool {
        match self {
            Node::Group { panes, .. } => panes.contains(&pane),
            Node::Split { a, b, .. } => a.holds(pane) || b.holds(pane),
        }
    }

    fn group_of(&mut self, pane: Pane) -> Option<&mut Node> {
        if !self.holds(pane) {
            return None;
        }
        match self {
            Node::Group { .. } => Some(self),
            Node::Split { a, b, .. } => if a.holds(pane) { a.group_of(pane) } else { b.group_of(pane) },
        }
    }

    fn put(&mut self, pane: Pane, zone: Zone, ratio: Option<f32>) {
        if let (Node::Group { panes, front }, Zone::Into) = (&mut *self, zone) {
            panes.push(pane);
            *front = panes.len() - 1;
            return;
        }
        let old = std::mem::replace(self, group(pane));
        let (row, first) = match zone {
            Zone::Left | Zone::Into => (true, true),
            Zone::Right => (true, false),
            Zone::Above => (false, true),
            Zone::Below => (false, false),
        };
        let (a, b) = if first { (group(pane), old) } else { (old, group(pane)) };
        *self = Node::Split { row, ratio, a: Box::new(a), b: Box::new(b) };
    }

    /// What is left of it without this pane.
    fn without(self, pane: Pane) -> Option<Node> {
        match self {
            Node::Group { mut panes, front } => {
                let gone = panes.iter().position(|p| *p == pane);
                panes.retain(|p| *p != pane);
                let front = if gone.is_some_and(|g| g < front) { front - 1 } else { front }.min(panes.len().saturating_sub(1));
                (!panes.is_empty()).then_some(Node::Group { panes, front })
            }
            Node::Split { row, ratio, a, b } => match (a.without(pane), b.without(pane)) {
                (Some(a), Some(b)) => Some(Node::Split { row, ratio, a: Box::new(a), b: Box::new(b) }),
                (a, b) => a.or(b),
            },
        }
    }
}

pub const RAIL: std::ops::RangeInclusive<f32> = 160. ..=420.;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Layout {
    grid: Option<Node>,
    /// The places' column.
    pub rail: bool,
    pub rail_shut: bool,
    pub rail_width: f32,
}

impl Default for Layout {
    /// The changes are what the panel is opened for, so the diff has the room.
    fn default() -> Self {
        let mut out = Self { grid: None, rail: true, rail_shut: false, rail_width: 220. };
        [Pane::Diff, Pane::Files, Pane::History].into_iter().for_each(|p| out.open(p));
        out
    }
}

impl Layout {
    pub fn grid(&self) -> Option<&Node> {
        self.grid.as_ref()
    }

    pub fn holds(&self, pane: Pane) -> bool {
        if pane == Pane::Locations { self.rail } else { self.grid.as_ref().is_some_and(|g| g.holds(pane)) }
    }

    pub fn open(&mut self, pane: Pane) {
        if pane == Pane::Locations {
            // Asking for it is asking to see it.
            (self.rail, self.rail_shut) = (true, false);
            return;
        }
        if self.holds(pane) {
            return self.front(pane);
        }
        let beside: &[(Pane, Zone)] = match pane {
            Pane::Diff => &[(Pane::Files, Zone::Right), (Pane::History, Zone::Right)],
            Pane::Files => &[(Pane::History, Zone::Above), (Pane::Diff, Zone::Left)],
            _ => &[(Pane::Files, Zone::Below), (Pane::Diff, Zone::Left)],
        };
        let Some(grid) = &mut self.grid else { return self.grid = Some(group(pane)) };
        match beside.iter().find(|(p, _)| grid.holds(*p)) {
            // The diff takes the full height, whatever stands in the column.
            Some((_, zone)) if pane == Pane::Diff => grid.put(pane, *zone, None),
            Some((by, zone)) => {
                if let Some(at) = grid.group_of(*by) {
                    at.put(pane, *zone, None);
                }
            }
            None => grid.put(pane, Zone::Right, None),
        }
    }

    pub fn close(&mut self, pane: Pane) {
        if pane == Pane::Locations {
            self.rail = false;
        } else {
            self.grid = self.grid.take().and_then(|g| g.without(pane));
        }
    }

    pub fn toggle(&mut self, pane: Pane) {
        if self.holds(pane) { self.close(pane) } else { self.open(pane) }
    }

    pub fn front(&mut self, pane: Pane) {
        if let Some(Node::Group { panes, front }) = self.grid.as_mut().and_then(|g| g.group_of(pane)) {
            *front = panes.iter().position(|p| *p == pane).unwrap_or(0);
        }
    }

    /// Put a pane into the group another one is in, or on one side of it.
    pub fn shift(&mut self, pane: Pane, by: Pane, zone: Zone) {
        if pane == by || pane == Pane::Locations || !self.holds(pane) {
            return;
        }
        self.close(pane);
        if let Some(at) = self.grid.as_mut().and_then(|g| g.group_of(by)) {
            at.put(pane, zone, Some(0.5));
        }
    }

    /// `path` goes to the second of a pair where it is true.
    pub fn set_ratio(&mut self, path: &[bool], to: f32) {
        let mut node = self.grid.as_mut();
        for second in path {
            node = match node {
                Some(Node::Split { a, b, .. }) => Some(if *second { b } else { a }),
                _ => None,
            };
        }
        if let Some(Node::Split { ratio, .. }) = node {
            *ratio = Some(to.clamp(0.1, 0.9));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shape(node: Option<&Node>) -> String {
        match node {
            None => "-".into(),
            Some(Node::Group { panes, .. }) => panes.iter().map(|p| &p.title()[..1]).collect(),
            Some(Node::Split { row, a, b, .. }) => format!("({}{}{})", shape(Some(a)), if *row { '|' } else { '/' }, shape(Some(b))),
        }
    }

    #[test]
    fn the_diff_has_the_height_and_the_files_stand_on_the_history() {
        assert_eq!(shape(Layout::default().grid()), "((F/H)|D)");
    }

    #[test]
    fn a_closed_pane_comes_back_where_it_was() {
        for pane in [Pane::Diff, Pane::Files, Pane::History] {
            let mut l = Layout::default();
            l.close(pane);
            assert!(!l.holds(pane));
            l.toggle(pane);
            assert_eq!(shape(l.grid()), "((F/H)|D)", "{pane:?}");
        }
        let mut l = Layout::default();
        ALL.into_iter().for_each(|p| l.close(p));
        assert_eq!(shape(l.grid()), "-");
        l.open(Pane::History);
        assert_eq!(shape(l.grid()), "H");
    }

    #[test]
    fn a_pane_is_dragged_into_a_group_or_beside_it() {
        let mut l = Layout::default();
        l.shift(Pane::History, Pane::Diff, Zone::Into);
        assert_eq!(shape(l.grid()), "(F|DH)");
        l.shift(Pane::Diff, Pane::Files, Zone::Below);
        assert_eq!(shape(l.grid()), "((F/D)|H)");
        l.shift(Pane::Files, Pane::Files, Zone::Left);
        assert_eq!(shape(l.grid()), "((F/D)|H)");
        l.set_ratio(&[false], 0.99);
        let kept: Layout = serde_json::from_str(&serde_json::to_string(&l).unwrap()).unwrap();
        assert_eq!(kept, l);
    }
}
