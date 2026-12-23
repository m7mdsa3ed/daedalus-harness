//! Network simplex: whole or part numbers for the ends of a set of arrows, each arrow at least so
//! long, with the sum of their weighted lengths as small as it can be. The layout uses it twice,
//! for which rank a card is in and for where in its rank it sits.

#[derive(Clone, Copy, Debug)]
pub struct Arrow {
    pub from: usize,
    pub to: usize,
    pub least: f32,
    pub weight: f32,
}

const NEAR: f32 = 1e-3;

struct Tree {
    on: Vec<bool>,
    /// The arrow each node hangs from, and the order they were reached in.
    parent: Vec<Option<usize>>,
    order: Vec<usize>,
    lead: Vec<usize>,
}

fn other(a: &Arrow, n: usize) -> usize {
    if a.from == n { a.to } else { a.from }
}

fn hang(count: usize, arrows: &[Arrow], near: &[Vec<usize>], on: Vec<bool>) -> Tree {
    let mut t = Tree { on, parent: vec![None; count], order: Vec::with_capacity(count), lead: vec![usize::MAX; count] };
    let mut stack = vec![0];
    t.lead[0] = 0;
    while let Some(n) = stack.pop() {
        t.order.push(n);
        for k in &near[n] {
            let m = other(&arrows[*k], n);
            if t.on[*k] && t.lead[m] == usize::MAX {
                t.lead[m] = n;
                t.parent[m] = Some(*k);
                stack.push(m);
            }
        }
    }
    t
}

/// The arrows must not go round in a circle.
pub fn solve(count: usize, given: &[Arrow]) -> Vec<f32> {
    if count == 0 {
        return Vec::new();
    }
    // A last node before all the others, so that it is always one piece.
    let root = count;
    let mut arrows = given.to_vec();
    let floor = given.iter().map(|a| a.least.min(0.)).sum::<f32>() - 1.;
    arrows.extend((0..count).map(|n| Arrow { from: root, to: n, least: floor, weight: 0. }));
    let count = count + 1;
    let mut near: Vec<Vec<usize>> = vec![Vec::new(); count];
    let mut entering = vec![0usize; count];
    for (k, a) in arrows.iter().enumerate() {
        near[a.from].push(k);
        near[a.to].push(k);
        entering[a.to] += 1;
    }
    // Every arrow long enough, by the longest way to each node.
    let mut at = vec![f32::NEG_INFINITY; count];
    at[root] = 0.;
    let mut ready = vec![root];
    while let Some(n) = ready.pop() {
        for k in &near[n] {
            let a = arrows[*k];
            if a.from == n {
                at[a.to] = at[a.to].max(at[n] + a.least);
                entering[a.to] -= 1;
                if entering[a.to] == 0 {
                    ready.push(a.to);
                }
            }
        }
    }
    let slack = |a: &Arrow, at: &[f32]| at[a.to] - at[a.from] - a.least;
    // A tree of arrows with nothing to spare, grown by moving it up to the nearest one outside.
    let mut on = vec![false; arrows.len()];
    let mut inside = vec![false; count];
    inside[0] = true;
    let mut size = 1;
    while size < count {
        let mut grew = true;
        while grew {
            grew = false;
            for (k, a) in arrows.iter().enumerate() {
                if inside[a.from] != inside[a.to] && slack(a, &at).abs() < NEAR {
                    (inside[a.from], inside[a.to], on[k]) = (true, true, true);
                    size += 1;
                    grew = true;
                }
            }
        }
        if size == count {
            break;
        }
        let nearest = arrows.iter().filter(|a| inside[a.from] != inside[a.to]).map(|a| (slack(a, &at), inside[a.from])).min_by(|a, b| a.0.total_cmp(&b.0));
        let Some((gap, leaves)) = nearest else { break };
        let by = if leaves { gap } else { -gap };
        (0..count).filter(|n| inside[*n]).for_each(|n| at[n] += by);
    }
    let mut net = vec![0f32; count];
    for a in &arrows {
        net[a.from] += a.weight;
        net[a.to] -= a.weight;
    }
    for round in 0..count * 12 {
        let t = hang(count, &arrows, &near, std::mem::take(&mut on));
        // What leaves each branch, less what comes into it: the gain or the cost of moving it.
        let mut below = net.clone();
        for n in t.order.iter().rev().filter(|n| t.parent[**n].is_some()) {
            let w = below[*n];
            below[t.lead[*n]] += w;
        }
        let cut = |n: usize| t.parent[n].map(|k| if arrows[k].from == n { below[n] } else { -below[n] }).unwrap_or(0.);
        let worst = if round < count * 4 { t.order.iter().copied().min_by(|a, b| cut(*a).total_cmp(&cut(*b))) } else { t.order.iter().copied().find(|n| cut(*n) < -NEAR) };
        let Some((branch, out)) = worst.filter(|n| cut(*n) < -NEAR).and_then(|n| Some((n, t.parent[n]?))) else { break };
        let mut in_branch = vec![false; count];
        in_branch[branch] = true;
        for n in t.order.iter().filter(|n| t.parent[**n].is_some()) {
            in_branch[*n] = in_branch[*n] || in_branch[t.lead[*n]];
        }
        let tail = in_branch[arrows[out].from];
        let next = arrows.iter().enumerate().filter(|(k, a)| !t.on[*k] && in_branch[a.from] != tail && in_branch[a.to] == tail).map(|(k, a)| (slack(a, &at), k)).min_by(|a, b| a.0.total_cmp(&b.0));
        on = t.on;
        let Some((gap, k)) = next else { break };
        (on[out], on[k]) = (false, true);
        (0..count).filter(|n| in_branch[*n] == tail).for_each(|n| at[n] -= gap);
    }
    at.truncate(root);
    let least = at.iter().copied().fold(f32::INFINITY, f32::min);
    at.iter_mut().for_each(|v| *v -= least);
    at
}

#[cfg(test)]
mod tests {
    use super::*;

    fn a(from: usize, to: usize, least: f32, weight: f32) -> Arrow {
        Arrow { from, to, least, weight }
    }

    #[test]
    fn arrows_are_as_short_as_they_can_be() {
        // 0 -> 1 -> 2 -> 3 and a side way 0 -> 4 -> 3: the side step sits by its heavier end.
        let y = solve(5, &[a(0, 1, 1., 1.), a(1, 2, 1., 1.), a(2, 3, 1., 1.), a(0, 4, 1., 1.), a(4, 3, 1., 3.)]);
        assert_eq!(y, [0., 1., 2., 3., 2.]);
        // A leaf with one way in is right after it, however long the rest is.
        let y = solve(4, &[a(0, 1, 1., 1.), a(1, 2, 1., 1.), a(1, 3, 1., 1.)]);
        assert_eq!(y, [0., 1., 2., 2.]);
    }

    #[test]
    fn two_pieces_and_none() {
        assert_eq!(solve(0, &[]), Vec::<f32>::new());
        let y = solve(4, &[a(0, 1, 5., 1.), a(2, 3, 7., 1.)]);
        assert!((y[1] - y[0] - 5.).abs() < 0.01 && (y[3] - y[2] - 7.).abs() < 0.01);
    }

    #[test]
    fn no_arrow_is_too_short_and_no_move_would_be_better() {
        // A made-up tangle, checked against every single node's move.
        let mut seed = 7u32;
        let mut next = |n: u32| {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            (seed >> 16) % n
        };
        for _ in 0..40 {
            let n = 14;
            let arrows: Vec<Arrow> = (0..30).filter_map(|_| {
                let (x, y) = (next(n) as usize, next(n) as usize);
                (x < y).then(|| a(x, y, 1. + next(4) as f32, 1. + next(3) as f32))
            }).collect();
            let y = solve(n as usize, &arrows);
            let cost = |y: &[f32]| arrows.iter().map(|a| (y[a.to] - y[a.from]) * a.weight).sum::<f32>();
            let fits = |y: &[f32]| arrows.iter().all(|a| y[a.to] - y[a.from] >= a.least - 0.01);
            assert!(fits(&y));
            for i in 0..n as usize {
                for by in [-1., 1.] {
                    let mut z = y.clone();
                    z[i] += by;
                    assert!(!fits(&z) || cost(&z) >= cost(&y) - 0.01);
                }
            }
        }
    }
}
