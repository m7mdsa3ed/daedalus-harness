//! Where the bays stand on the wall, and the threads in them. What is being watched must not walk about, so
//! a bay keeps its column while others come and go, and a thread keeps its own in its bay.

use crate::flow::{BAY_PAD, HANG, POST_W, READ, Rect};
use std::collections::HashMap;

type Pt = (f32, f32);

/// Between two bays, between two threads in one, and between a thread and who hangs under it.
const BAYS: f32 = 28.;
const POSTS: f32 = 16.;
const KIN: f32 = 8.;
/// About how far down a column of threads goes before there is another beside it.
const LONG: f32 = 440.;
/// What the room is taken for until it has been seen.
const USUAL: Pt = (1_200., 800.);

/// A project by its card, and the threads that stand in it by theirs.
#[derive(Clone, Debug, PartialEq)]
pub struct Bay {
    pub id: String,
    pub card: usize,
    pub threads: Vec<(String, usize)>,
}

/// Things of unlike heights side by side. Each stays in the column it was put in.
#[derive(Default, Debug)]
struct Columns(Vec<Vec<String>>);

impl Columns {
    /// These things in so many columns. A new one goes where there is most room.
    fn hold(&mut self, things: &[(String, f32)], many: usize) {
        let many = many.clamp(1, things.len().max(1));
        for column in &mut self.0 {
            column.retain(|id| things.iter().any(|t| t.0 == *id));
        }
        // A column that emptied would be a hole in the wall, so all of them are dealt again.
        if self.0.len() != many || self.0.iter().any(Vec::is_empty) {
            self.0 = vec![Vec::new(); many];
        }
        let mut deep: Vec<f32> = self.0.iter().map(|c| things.iter().filter(|t| c.contains(&t.0)).map(|t| t.1).sum()).collect();
        for (id, tall) in things {
            if self.0.iter().any(|c| c.contains(id)) {
                continue;
            }
            let at = shortest(&deep);
            self.0[at].push(id.clone());
            deep[at] += tall;
        }
    }
}

fn shortest(deep: &[f32]) -> usize {
    (0..deep.len()).min_by(|a, b| deep[*a].total_cmp(&deep[*b])).unwrap_or(0)
}

/// How many bays stand side by side: as many as show the most of them at once, but never so many that they
/// have to be drawn too small to read. Of two ways as good, the narrower.
fn abreast(sizes: &[Pt], room: Pt) -> usize {
    let mut best = (1, 0f32);
    for many in 1..=sizes.len().min(6) {
        let mut columns = vec![(0f32, 0f32); many];
        for (w, h) in sizes {
            let deep: Vec<f32> = columns.iter().map(|c| c.1).collect();
            let at = shortest(&deep);
            columns[at] = (columns[at].0.max(*w), columns[at].1 + h + BAYS);
        }
        let wide: f32 = columns.iter().map(|c| c.0 + BAYS).sum();
        let tall = columns.iter().map(|c| c.1).fold(1., f32::max);
        if many > 1 && room.0 / wide < READ {
            break;
        }
        let zoom = (room.0 / wide).min(room.1 / tall).min(1.);
        if zoom > best.1 + 0.01 {
            best = (many, zoom);
        }
    }
    best.0
}

/// How many columns the threads of a bay stand in, when all of them together are this tall. It keeps those
/// it has until they are far too long or too short: one that starts must not move all the others.
fn deal(tall: f32, had: usize, most: usize) -> usize {
    let each = tall / had.max(1) as f32;
    let keeps = (1..=most).contains(&had) && each <= LONG * 1.6 && (had == 1 || each >= LONG * 0.5);
    if keeps { had } else { ((tall / LONG).round() as usize).clamp(1, most) }
}

/// A thread with who it sent out hanging under it, each a step further in. Every card by its number and
/// where it is from the tree's own corner, and how large all of it is.
fn tree(root: usize, sizes: &[Pt], kids: &[Vec<usize>]) -> (Vec<(usize, Rect)>, Pt) {
    fn place(n: usize, x: f32, next: &mut f32, sizes: &[Pt], kids: &[Vec<usize>], out: &mut Vec<(usize, Rect)>) {
        let (w, h) = sizes[n];
        out.push((n, Rect { x, y: *next, w, h }));
        *next += h + KIN;
        for kid in &kids[n] {
            place(*kid, x + HANG, next, sizes, kids, out);
        }
    }
    let (mut out, mut next) = (Vec::new(), 0.);
    place(root, 0., &mut next, sizes, kids, &mut out);
    let wide = out.iter().map(|(_, r)| r.x + r.w).fold(0., f32::max);
    (out, (wide, next - KIN))
}

#[derive(Default)]
pub struct Wall {
    bays: Columns,
    inside: HashMap<String, Columns>,
    known: Vec<String>,
    room: Pt,
}

impl Wall {
    /// The place of every card by its number. `sizes` has a bay as large as its head; the rest of it is as
    /// large as what stands in it.
    pub fn lay(&mut self, bays: &[Bay], sizes: &[Pt], links: &[(usize, usize)], room: Pt) -> Vec<Rect> {
        let room = if room.0 > 2. && room.1 > 2. { room } else { USUAL };
        let mut kids = vec![Vec::new(); sizes.len()];
        for (a, b) in links {
            kids[*a].push(*b);
        }
        self.inside.retain(|id, _| bays.iter().any(|b| b.id == *id));
        // Each bay by itself first, from its own corner.
        let mut blocks: Vec<(Pt, Vec<(usize, Rect)>)> = Vec::new();
        for bay in bays {
            let head = sizes[bay.card];
            let trees: Vec<_> = bay.threads.iter().map(|(_, card)| tree(*card, sizes, &kids)).collect();
            let widest = trees.iter().map(|t| t.1.0).fold(POST_W, f32::max);
            // A narrow page has room for one column, whatever a bay would like.
            let most = ((room.0 / READ - BAY_PAD * 2. + POSTS) / (widest + POSTS)).floor().max(1.) as usize;
            let tall: Vec<(String, f32)> = bay.threads.iter().zip(&trees).map(|((id, _), t)| (id.clone(), t.1.1 + POSTS)).collect();
            let columns = self.inside.entry(bay.id.clone()).or_default();
            columns.hold(&tall, deal(tall.iter().map(|t| t.1).sum(), columns.0.len(), most));
            let (mut cards, mut x, mut deep) = (Vec::new(), BAY_PAD, head.1);
            for column in &columns.0 {
                let (mut y, mut wide) = (head.1, 0f32);
                for id in column {
                    let Some(n) = bay.threads.iter().position(|t| t.0 == *id) else { continue };
                    let (own, size) = &trees[n];
                    cards.extend(own.iter().map(|(card, r)| (*card, Rect { x: r.x + x, y: r.y + y, ..*r })));
                    deep = deep.max(y + size.1 + BAY_PAD);
                    y += size.1 + POSTS;
                    wide = wide.max(size.0);
                }
                x += wide + POSTS;
            }
            blocks.push((((x - POSTS + BAY_PAD).max(head.0), deep), cards));
        }
        // How many stand side by side is asked again only when there are others, or another room.
        let known: Vec<String> = bays.iter().map(|b| b.id.clone()).collect();
        if known != self.known || (self.room.0 - room.0).abs().max((self.room.1 - room.1).abs()) > 1. {
            let own: Vec<Pt> = blocks.iter().map(|b| b.0).collect();
            let tall: Vec<(String, f32)> = known.iter().cloned().zip(own.iter().map(|s| s.1 + BAYS)).collect();
            self.bays.hold(&tall, abreast(&own, room));
            (self.known, self.room) = (known, room);
        }
        let mut out = vec![Rect::default(); sizes.len()];
        let mut x = 0.;
        for column in &self.bays.0 {
            let own: Vec<usize> = column.iter().filter_map(|id| bays.iter().position(|b| b.id == *id)).collect();
            // Those over one another are as wide as each other, so their edges meet in a line.
            let wide = own.iter().map(|n| blocks[*n].0.0).fold(0., f32::max);
            let mut y = 0.;
            for n in own {
                let (size, cards) = &blocks[n];
                out[bays[n].card] = Rect { x, y, w: wide, h: size.1 };
                for (card, r) in cards {
                    out[*card] = Rect { x: r.x + x, y: r.y + y, ..*r };
                }
                y += size.1 + BAYS;
            }
            x += wide + BAYS;
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// So many projects with so many threads each: the bays, and the sizes of all the cards.
    fn made(threads: &[usize]) -> (Vec<Bay>, Vec<Pt>) {
        let (mut bays, mut sizes) = (Vec::new(), Vec::new());
        for (n, count) in threads.iter().enumerate() {
            sizes.push((POST_W + BAY_PAD * 2., 90.));
            let card = sizes.len() - 1;
            let own = (0..*count).map(|t| {
                sizes.push((POST_W, 110. + 17. * (t % 2) as f32));
                (format!("{n}-{t}"), sizes.len() - 1)
            }).collect();
            bays.push(Bay { id: n.to_string(), card, threads: own });
        }
        (bays, sizes)
    }

    fn within(a: &Rect, b: &Rect) -> bool {
        a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w + 0.1 && a.y + a.h <= b.y + b.h + 0.1
    }

    fn apart(a: &Rect, b: &Rect) -> bool {
        a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y
    }

    #[test]
    fn threads_stand_in_their_bay_under_its_head_and_nothing_overlaps() {
        let (bays, sizes) = made(&[1, 5, 12, 0, 3]);
        for room in [(1_600., 900.), (700., 900.), (390., 700.), (0., 0.)] {
            let r = Wall::default().lay(&bays, &sizes, &[], room);
            for (n, bay) in bays.iter().enumerate() {
                for (k, (_, card)) in bay.threads.iter().enumerate() {
                    assert!(within(&r[*card], &r[bay.card]), "{room:?} {n}");
                    assert!(r[*card].y >= r[bay.card].y + 90., "{room:?} {n}: under the head");
                    assert!(bay.threads[k + 1..].iter().all(|(_, other)| apart(&r[*card], &r[*other])), "{room:?} {n}");
                }
                assert!(bays[n + 1..].iter().all(|other| apart(&r[bay.card], &r[other.card])), "{room:?} {n}");
            }
        }
    }

    #[test]
    fn who_a_thread_sent_out_hangs_under_it_and_ends_where_it_does() {
        let bays = [Bay { id: "p".into(), card: 0, threads: vec![("t".into(), 1), ("u".into(), 5)] }];
        // A thread, a workflow under it, a step of that, a subagent beside the workflow; and another thread.
        let (one, two) = (POST_W - HANG, POST_W - HANG * 2.);
        let sizes = [(312., 90.), (POST_W, 100.), (one, 60.), (two, 60.), (one, 60.), (POST_W, 100.)];
        let r = Wall::default().lay(&bays, &sizes, &[(1, 2), (2, 3), (1, 4)], (1_600., 900.));
        assert_eq!([r[2].x, r[3].x, r[4].x].map(|x| x - r[1].x), [HANG, HANG * 2., HANG]);
        assert!((2..5).all(|n| r[n].y == r[n - 1].y + r[n - 1].h + KIN), "{r:?}");
        assert!((2..5).all(|n| r[n].x + r[n].w == r[1].x + r[1].w), "they end in one line: {r:?}");
        assert!((1..6).all(|n| within(&r[n], &r[0])) && r[5].y == r[4].y + r[4].h + POSTS);
    }

    #[test]
    fn a_bay_gets_another_column_only_when_one_is_far_too_long() {
        assert_eq!([300., 700., 900., 5_000.].map(|tall| deal(tall, 0, 3)), [1, 2, 2, 3]);
        // The same bay on its way up and down again: it does not go back and forth.
        assert_eq!((deal(700., 1, 3), deal(710., 1, 3), deal(700., 2, 3), deal(450., 2, 3), deal(430., 2, 3)), (1, 2, 2, 2, 1));
        // A page that has become narrow has no room for those it had.
        assert_eq!(deal(900., 3, 1), 1);
    }

    /// A subagent that starts or ends makes its bay taller or shorter, and that moves nobody to another column.
    #[test]
    fn a_bay_keeps_its_column_while_its_threads_come_and_go() {
        let mut wall = Wall::default();
        let room = (1_600., 900.);
        let (bays, sizes) = made(&[2, 2, 2, 2]);
        let columns = |r: &[Rect], bays: &[Bay]| bays.iter().map(|b| r[b.card].x).collect::<Vec<_>>();
        let before = columns(&wall.lay(&bays, &sizes, &[], room), &bays);
        assert!(before.windows(2).any(|x| x[0] != x[1]), "more than one column: {before:?}");
        let (busy, tall) = made(&[3, 2, 1, 2]);
        assert_eq!(columns(&wall.lay(&busy, &tall, &[], room), &busy), before);
        // One that comes back into a wall that has room for it moves nobody either.
        let (more, sizes) = made(&[3, 2, 1, 2, 1]);
        assert_eq!(columns(&wall.lay(&more, &sizes, &[], room), &more)[..4], before);
    }

    #[test]
    fn a_thread_that_ends_leaves_the_others_in_their_columns() {
        let mut columns = Columns::default();
        let things = |ids: &[&str]| ids.iter().map(|id| (id.to_string(), 100.)).collect::<Vec<_>>();
        columns.hold(&things(&["a", "b", "c", "d", "e"]), 2);
        assert_eq!(columns.0, [["a", "c", "e"].map(String::from).to_vec(), ["b", "d"].map(String::from).to_vec()]);
        columns.hold(&things(&["b", "c", "d", "e"]), 2);
        assert_eq!(columns.0, [["c", "e"].map(String::from).to_vec(), ["b", "d"].map(String::from).to_vec()]);
        // And one that starts goes where there is room.
        columns.hold(&things(&["b", "c", "d", "e", "f", "g"]), 2);
        assert_eq!(columns.0.iter().map(Vec::len).collect::<Vec<_>>(), [3, 3]);
    }

    #[test]
    fn a_wide_room_has_more_columns_and_a_phone_has_one() {
        let sizes = [(312., 500.); 6];
        assert_eq!(abreast(&sizes, (390., 700.)), 1);
        assert!(abreast(&sizes, (1_800., 900.)) >= 3);
        assert_eq!(abreast(&[(312., 300.)], (1_800., 900.)), 1);
        assert_eq!(abreast(&[], (1_800., 900.)), 1);
    }
}
