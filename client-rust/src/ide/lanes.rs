//! A list of commits laid out as lanes, newest first, the way `git log --graph` walks them: an open
//! lane waits for a hash, a commit takes the first lane waiting for it (or opens one) and hands it to
//! its first parent, and its other parents get lanes of their own.

use serde_json::Value;

/// How much room a lane takes, and how many are drawn side by side before they lie on each other.
pub const WIDTH: f32 = 14.;
const MOST: usize = 6;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Row {
    /// The lane the commit's dot is in.
    pub lane: usize,
    /// The lanes with a line above it, and below it.
    pub above: Vec<usize>,
    pub below: Vec<usize>,
    pub merge: bool,
}

pub fn layout<'a>(commits: impl IntoIterator<Item = &'a Value>) -> Vec<Row> {
    let mut lanes: Vec<Option<&str>> = Vec::new();
    let open = |lanes: &[Option<&str>]| lanes.iter().enumerate().filter(|(_, l)| l.is_some()).map(|(n, _)| n).collect::<Vec<_>>();
    let mut rows = Vec::new();
    for commit in commits {
        let hash = commit["hash"].as_str().unwrap_or_default();
        let parents: Vec<&str> = commit["parents"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
        let above = open(&lanes);
        let lane = lanes.iter().position(|l| *l == Some(hash)).or_else(|| lanes.iter().position(Option::is_none)).unwrap_or(lanes.len());
        if lane == lanes.len() {
            lanes.push(None);
        }
        lanes[lane] = parents.first().copied();
        // Two branches that reach the same commit are one line from here down.
        for (n, l) in lanes.iter_mut().enumerate() {
            if n != lane && *l == Some(hash) {
                *l = None;
            }
        }
        for parent in parents.iter().skip(1) {
            match lanes.iter().position(Option::is_none) {
                Some(free) => lanes[free] = Some(parent),
                None => lanes.push(Some(parent)),
            }
        }
        rows.push(Row { lane, above, below: open(&lanes), merge: parents.len() > 1 });
    }
    rows
}

/// The middle of a lane.
pub fn x(lane: usize) -> f32 {
    lane.min(MOST - 1) as f32 * WIDTH + WIDTH / 2.
}

pub fn width(rows: &[Row]) -> f32 {
    rows.iter().map(|r| r.above.len().max(r.below.len())).max().unwrap_or(1).clamp(1, MOST) as f32 * WIDTH
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_merge_fans_out_and_closes_where_its_lines_meet() {
        let log = [json!({"hash": "m", "parents": ["b", "x"]}), json!({"hash": "b", "parents": ["a"]}), json!({"hash": "x", "parents": ["a"]}), json!({"hash": "a", "parents": []})];
        let rows = layout(&log);
        assert_eq!(rows.iter().map(|r| r.lane).collect::<Vec<_>>(), [0, 0, 1, 0]);
        assert_eq!((rows[0].below.clone(), rows[0].merge), (vec![0, 1], true));
        assert_eq!((rows[3].above.clone(), rows[3].below.clone()), (vec![0, 1], vec![]));
        assert_eq!(width(&rows), 2. * WIDTH);
    }

    #[test]
    fn a_branch_nothing_waits_for_opens_a_lane_of_its_own() {
        let log = [json!({"hash": "b", "parents": ["a"]}), json!({"hash": "s", "parents": ["a"]}), json!({"hash": "a", "parents": []})];
        assert_eq!(layout(&log).iter().map(|r| r.lane).collect::<Vec<_>>(), [0, 1, 0]);
    }

    #[test]
    fn many_lanes_lie_on_each_other_instead_of_taking_the_page() {
        assert_eq!(x(40), x(5));
        assert_eq!(width(&[Row { below: (0..40).collect(), ..Default::default() }]), 6. * WIDTH);
        assert_eq!(width(&[]), WIDTH);
    }
}
