//! Panes in splits, as a tree. The dock and the dock inside a thread are both one of these.

use gpui_kit::{Bounds, Pixels, Point};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    Left,
    Right,
    Top,
    Bottom,
}

impl Side {
    pub fn across(self) -> bool {
        matches!(self, Side::Left | Side::Right)
    }
    pub fn first(self) -> bool {
        matches!(self, Side::Left | Side::Top)
    }
}

pub enum Node {
    Pane(u64),
    Split { row: bool, ratio: f32, a: Box<Node>, b: Box<Node> },
}

/// Put a new pane beside this one. `ratio` is how much of the space the first of the two gets.
pub fn split(node: &mut Node, target: u64, pane: u64, side: Side, ratio: f32) -> bool {
    match node {
        Node::Pane(id) if *id == target => {
            let old = std::mem::replace(node, Node::Pane(pane));
            *node = beside(old, pane, side, ratio);
            true
        }
        Node::Pane(_) => false,
        Node::Split { a, b, .. } => split(a, target, pane, side, ratio) || split(b, target, pane, side, ratio),
    }
}

/// All of this on one side, and a new pane on the other.
pub fn beside(old: Node, pane: u64, side: Side, ratio: f32) -> Node {
    let (old, new) = (Box::new(old), Box::new(Node::Pane(pane)));
    let (a, b) = if side.first() { (new, old) } else { (old, new) };
    Node::Split { row: side.across(), ratio, a, b }
}

/// Take a pane out; its sibling fills the space.
pub fn remove(node: &mut Node, target: u64) {
    let is = |n: &Node| matches!(n, Node::Pane(id) if *id == target);
    if let Node::Split { a, b, .. } = node {
        if is(a) || is(b) {
            let keep = if is(a) { b } else { a };
            let keep = std::mem::replace(&mut **keep, Node::Pane(target));
            *node = keep;
        } else {
            remove(a, target);
            remove(b, target);
        }
    }
}

pub fn at<'a>(node: &'a Node, path: &[bool]) -> &'a Node {
    match (node, path.split_first()) {
        (Node::Split { a, b, .. }, Some((step, rest))) => at(if *step { b } else { a }, rest),
        _ => node,
    }
}

pub fn set_ratio(node: &mut Node, path: &[bool], next: f32) {
    if let Node::Split { ratio, a, b, .. } = node {
        match path.split_first() {
            None => *ratio = next,
            Some((step, rest)) => set_ratio(if *step { b } else { a }, rest, next),
        }
    }
}

/// The panes, left to right and top to bottom.
pub fn order(node: &Node, out: &mut Vec<u64>) {
    match node {
        Node::Pane(id) => out.push(*id),
        Node::Split { a, b, .. } => {
            order(a, out);
            order(b, out);
        }
    }
}

/// The turns to take to get to a pane.
pub fn path_to(node: &Node, target: u64) -> Option<Vec<bool>> {
    match node {
        Node::Pane(id) => (*id == target).then(Vec::new),
        Node::Split { a, b, .. } => [(false, a), (true, b)].into_iter().find_map(|(step, n)| {
            let mut rest = path_to(n, target)?;
            rest.insert(0, step);
            Some(rest)
        }),
    }
}

/// How many panes stand side by side along one direction.
fn width(node: &Node, across: bool) -> f32 {
    match node {
        Node::Split { row, a, b, .. } if *row == across => width(a, across) + width(b, across),
        _ => 1.,
    }
}

/// Every pane of the run this split belongs to gets the same share. A split the other way inside it
/// keeps its own.
pub fn even(node: &mut Node) {
    if let Node::Split { row, .. } = node {
        let across = *row;
        share(node, across);
    }
}

fn share(node: &mut Node, across: bool) {
    if let Node::Split { row, ratio, a, b } = node
        && *row == across
    {
        let (left, right) = (width(a, across), width(b, across));
        *ratio = left / (left + right);
        share(a, across);
        share(b, across);
    }
}

/// Even out the run a divider belongs to, from the outermost split of it.
pub fn even_at(root: &mut Node, path: &[bool]) {
    let Node::Split { row: across, .. } = at(root, path) else { return };
    let across = *across;
    let start = (0..=path.len()).rev().take_while(|n| matches!(at(root, &path[..*n]), Node::Split { row, .. } if *row == across)).last().unwrap_or(path.len());
    even(at_mut(root, &path[..start]));
}

/// Even out the row and the column a pane stands in.
pub fn even_around(root: &mut Node, target: u64) {
    let Some(path) = path_to(root, target) else { return };
    for across in [true, false] {
        // The outermost split of the unbroken run of this direction that ends at the pane.
        let mut start = None;
        for n in (0..path.len()).rev() {
            match at(root, &path[..n]) {
                Node::Split { row, .. } if *row == across => start = Some(n),
                _ if start.is_some() => break,
                _ => {}
            }
        }
        if let Some(n) = start {
            even(at_mut(root, &path[..n]));
        }
    }
}

fn at_mut<'a>(node: &'a mut Node, path: &[bool]) -> &'a mut Node {
    match path.split_first() {
        Some((step, rest)) => match node {
            Node::Split { a, b, .. } => at_mut(if *step { b } else { a }, rest),
            other => other,
        },
        None => node,
    }
}

/// The pane next to this one on a side, whichever of them its edge meets first.
pub fn neighbour(root: &Node, target: u64, side: Side) -> Option<u64> {
    let path = path_to(root, target)?;
    let n = (0..path.len()).rev().find(|n| matches!(at(root, &path[..*n]), Node::Split { row, .. } if *row == side.across()) && path[*n] == side.first())?;
    let mut to = path[..n].to_vec();
    to.push(!path[n]);
    let mut node = at(root, &to);
    while let Node::Split { row, a, b, .. } = node {
        node = if *row == side.across() && side.first() { b } else { a };
    }
    if let Node::Pane(id) = node { Some(*id) } else { None }
}

/// Move the edge of a pane towards a side by this much of the whole. With nothing that way it gives
/// way instead.
pub fn nudge(root: &mut Node, target: u64, side: Side, by: f32) -> bool {
    let Some(path) = path_to(root, target) else { return false };
    let along = |n: &usize, towards: bool| matches!(at(root, &path[..*n]), Node::Split { row, .. } if *row == side.across()) && (path[*n] == side.first()) == towards;
    let Some(n) = (0..path.len()).rev().find(|n| along(n, true)).or_else(|| (0..path.len()).rev().find(|n| along(n, false))) else { return false };
    if let Node::Split { ratio, .. } = at_mut(root, &path[..n]) {
        *ratio = (*ratio + if side.first() { -by } else { by }).clamp(0.12, 0.88);
    }
    true
}

/// Where a tab let go of here would go: beside the pane, or into it. The nearer edge wins, and a
/// corner is a column, which is the smaller change to read.
pub fn side_at(bounds: Bounds<Pixels>, at: Point<Pixels>) -> Option<Side> {
    const EDGE: f32 = 0.25;
    let x = f32::from(at.x - bounds.left()) / f32::from(bounds.size.width).max(1.);
    let y = f32::from(at.y - bounds.top()) / f32::from(bounds.size.height).max(1.);
    let (dx, dy) = (x.min(1. - x), y.min(1. - y));
    if dx <= dy && dx <= EDGE {
        Some(if x < 0.5 { Side::Left } else { Side::Right })
    } else if dy < dx && dy <= EDGE {
        Some(if y < 0.5 { Side::Top } else { Side::Bottom })
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use gpui_kit::{point, px, size};

    fn ratios(node: &Node, out: &mut Vec<f32>) {
        if let Node::Split { ratio, a, b, .. } = node {
            out.push((ratio * 100.).round() / 100.);
            ratios(a, out);
            ratios(b, out);
        }
    }

    /// 0 | (1 over 2) | 3
    fn grid() -> Node {
        let mut root = Node::Pane(0);
        split(&mut root, 0, 1, Side::Right, 0.5);
        split(&mut root, 1, 3, Side::Right, 0.5);
        split(&mut root, 1, 2, Side::Bottom, 0.7);
        root
    }

    #[test]
    fn a_pane_is_found_and_so_are_the_ones_beside_it() {
        let root = grid();
        let mut all = Vec::new();
        order(&root, &mut all);
        assert_eq!(all, [0, 1, 2, 3]);
        assert_eq!(neighbour(&root, 0, Side::Right), Some(1));
        assert_eq!(neighbour(&root, 3, Side::Left), Some(1));
        assert_eq!(neighbour(&root, 1, Side::Bottom), Some(2));
        assert_eq!(neighbour(&root, 2, Side::Left), Some(0));
        assert_eq!(neighbour(&root, 0, Side::Left), None);
        assert_eq!(neighbour(&root, 0, Side::Top), None);
    }

    #[test]
    fn even_shares_are_even_whatever_the_nesting() {
        let mut root = grid();
        even_around(&mut root, 3);
        let mut out = Vec::new();
        ratios(&root, &mut out);
        // A third, then half of what is left; the column inside is somebody else's.
        assert_eq!(out, [0.33, 0.5, 0.7]);
        even_at(&mut root, &[true]);
        out.clear();
        ratios(&root, &mut out);
        assert_eq!(out, [0.33, 0.5, 0.7]);
        even_around(&mut root, 2);
        // The column is evened too.
        out.clear();
        ratios(&root, &mut out);
        assert_eq!(out, [0.33, 0.5, 0.5]);
    }

    #[test]
    fn a_nudge_moves_the_edge_it_points_at_or_gives_way() {
        let mut root = Node::Pane(0);
        assert!(!nudge(&mut root, 0, Side::Right, 0.1));
        split(&mut root, 0, 1, Side::Right, 0.5);
        assert!(nudge(&mut root, 0, Side::Right, 0.1));
        assert!(nudge(&mut root, 1, Side::Right, 0.1));
        assert!(!nudge(&mut root, 0, Side::Top, 0.1));
        let mut out = Vec::new();
        ratios(&root, &mut out);
        assert_eq!(out, [0.7]);
    }

    #[test]
    fn the_nearer_edge_takes_a_drop_and_the_middle_joins() {
        let bounds = Bounds::new(point(px(100.), px(0.)), size(px(400.), px(200.)));
        let at = |x: f32, y: f32| side_at(bounds, point(px(x), px(y)));
        assert_eq!(at(120., 100.), Some(Side::Left));
        assert_eq!(at(480., 100.), Some(Side::Right));
        assert_eq!(at(300., 10.), Some(Side::Top));
        assert_eq!(at(300., 190.), Some(Side::Bottom));
        assert_eq!(at(300., 100.), None);
        assert_eq!(at(104., 2.), Some(Side::Left));
    }
}
