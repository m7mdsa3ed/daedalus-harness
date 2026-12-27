//! Not in upstream. A view that does not scroll by itself still stands in something that does, and a
//! long one was laid out and painted whole in every frame of it. The height of each plain block is kept
//! here once it has been laid out, and a run of such blocks is one element from then on, which draws
//! only those in sight.
//!
//! Only text is skipped. A code block and a table keep where they were scrolled to, which is lost when
//! they are not drawn, and a picture or a custom node may change its height by itself.

use std::{cell::RefCell, ops::Range, rc::Rc, sync::Arc};

use gpui::{
    AnyElement, App, AvailableSpace, Bounds, Element, ElementId, GlobalElementId,
    InspectorElementId, IntoElement, LayoutId, ParentElement as _, Pixels, Style, Styled as _,
    Window, div, point, px, relative, size,
};

use super::{
    document::{NodeRenderOptions, flow_position},
    node::{BlockNode, NodeContext},
};

/// How far out of sight a block is still drawn.
const NEAR: Pixels = px(40.);

#[derive(Clone, Copy, Debug, Default, PartialEq)]
enum Height {
    #[default]
    Unknown,
    Known(Pixels),
    /// It is always drawn.
    Never,
}

/// The heights of a document's top-level blocks, at one width.
#[derive(Debug, Default)]
pub(super) struct BlockHeights {
    width: Pixels,
    /// Two frames in a row had this width. While it changes, every block is laid out.
    settled: bool,
    heights: Vec<Height>,
    /// How many blocks were laid out in the last frame.
    drawn: usize,
}

pub(super) type SharedHeights = Rc<RefCell<BlockHeights>>;

impl BlockHeights {
    /// Everything has to be measured again.
    pub(super) fn forget(&mut self) {
        self.heights.clear();
    }

    /// Text was added: only this many blocks are what they were.
    pub(super) fn keep(&mut self, unchanged: usize) {
        self.heights.truncate(unchanged);
    }

    /// The width the view has turned out to have. Answers whether what was drawn was for another one.
    pub(super) fn saw_width(&mut self, width: Pixels) -> bool {
        let was_settled = self.settled;
        self.settled = self.width == width;
        self.width = width;
        was_settled && !self.settled
    }

    pub(super) fn drawn(&self) -> usize {
        self.drawn
    }

    fn height(&self, ix: usize) -> Height {
        self.heights.get(ix).copied().unwrap_or_default()
    }

    fn set(&mut self, ix: usize, height: Height) {
        if self.heights.len() <= ix {
            self.heights.resize(ix + 1, Height::Unknown);
        }
        self.heights[ix] = height;
    }
}

/// How many blocks at the start of a document an append has left alone. The last one was parsed again.
pub(super) fn unchanged_blocks(old: &[BlockNode], new: &[BlockNode]) -> usize {
    let kept = old.len().min(new.len());
    old.iter()
        .zip(new.iter())
        .take(kept.saturating_sub(1))
        .take_while(|(old, new)| old.span().is_some_and(|span| new.span() == Some(span)))
        .count()
}

/// The blocks of a document, those out of sight left out where `skips` and their heights are known.
pub(super) fn blocks(
    blocks: &Arc<Vec<BlockNode>>,
    heights: &SharedHeights,
    skips: bool,
    node_cx: &NodeContext,
    window: &mut Window,
    cx: &mut App,
) -> Vec<AnyElement> {
    let known: Vec<Height> = {
        let mut heights = heights.borrow_mut();
        heights.drawn = 0;
        let skips = skips && heights.settled;
        (0..blocks.len())
            .map(|ix| if skips { heights.height(ix) } else { Height::Unknown })
            .collect()
    };
    let mut shared = None;
    let mut children = Vec::new();
    let mut ix = 0;
    while ix < blocks.len() {
        let run: Vec<Pixels> = known[ix..]
            .iter()
            .map_while(|height| match height {
                Height::Known(height) => Some(*height),
                _ => None,
            })
            .collect();
        if run.is_empty() {
            children.push(
                Measured {
                    ix,
                    text_only: is_text(&blocks[ix]),
                    heights: heights.clone(),
                    child: draw(blocks, ix, node_cx, window, cx),
                }
                .into_any_element(),
            );
            ix += 1;
            continue;
        }
        let range = ix..ix + run.len();
        ix = range.end;
        children.push(
            Run {
                range,
                tall: run,
                blocks: blocks.clone(),
                node_cx: shared.get_or_insert_with(|| Rc::new(node_cx.clone())).clone(),
                heights: heights.clone(),
                drawn: Vec::new(),
            }
            .into_any_element(),
        );
    }
    children
}

fn draw(
    blocks: &[BlockNode],
    ix: usize,
    node_cx: &NodeContext,
    window: &mut Window,
    cx: &mut App,
) -> AnyElement {
    let (is_first, prev) = flow_position(blocks, ix);
    blocks[ix].render_block(
        NodeRenderOptions {
            ix,
            is_last: ix + 1 == blocks.len(),
            is_first,
            prev,
            ..Default::default()
        },
        node_cx,
        window,
        cx,
    )
}

/// Whether there is nothing in it but words.
fn is_text(block: &BlockNode) -> bool {
    match block {
        BlockNode::Paragraph(words) | BlockNode::Heading { children: words, .. } => words
            .children
            .iter()
            .all(|node| node.image.is_none() && node.custom.is_none()),
        BlockNode::Blockquote { children, .. }
        | BlockNode::List { children, .. }
        | BlockNode::ListItem { children, .. } => children.iter().all(is_text),
        BlockNode::HorizontalRule { .. } | BlockNode::Definition { .. } => true,
        _ => false,
    }
}

/// A block that is drawn whether it is in sight or not, and measured while it is.
struct Measured {
    ix: usize,
    text_only: bool,
    heights: SharedHeights,
    child: AnyElement,
}

impl Element for Measured {
    type RequestLayoutState = ();
    type PrepaintState = ();

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, ()) {
        (self.child.request_layout(window, cx), ())
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut (),
        window: &mut Window,
        cx: &mut App,
    ) {
        {
            let mut heights = self.heights.borrow_mut();
            heights.drawn += 1;
            if heights.height(self.ix) != Height::Never {
                let height = if self.text_only {
                    Height::Known(bounds.size.height)
                } else {
                    Height::Never
                };
                heights.set(self.ix, height);
            }
        }
        self.child.prepaint(window, cx);
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        _: Bounds<Pixels>,
        _: &mut (),
        _: &mut (),
        window: &mut Window,
        cx: &mut App,
    ) {
        self.child.paint(window, cx);
    }
}

/// Blocks one under the other whose heights are known.
struct Run {
    range: Range<usize>,
    tall: Vec<Pixels>,
    blocks: Arc<Vec<BlockNode>>,
    node_cx: Rc<NodeContext>,
    heights: SharedHeights,
    drawn: Vec<AnyElement>,
}

impl Element for Run {
    type RequestLayoutState = ();
    type PrepaintState = ();

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, ()) {
        let mut style = Style::default();
        style.size.width = relative(1.).into();
        style.size.height = self.tall.iter().fold(px(0.), |sum, tall| sum + *tall).into();
        style.flex_shrink = 0.;
        (window.request_layout(style, None, cx), ())
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut (),
        window: &mut Window,
        cx: &mut App,
    ) {
        let sight = window.content_mask().bounds;
        let (from, to) = (sight.top() - NEAR, sight.bottom() + NEAR);
        let slack = px(1.5 / window.scale_factor());
        let mut top = bounds.top();
        for (ix, tall) in self.range.clone().zip(self.tall.iter().copied()) {
            let bottom = top + tall;
            if top > to {
                break;
            }
            if bottom >= from {
                let block = draw(&self.blocks, ix, &self.node_cx, window, cx);
                let mut block = div().w(bounds.size.width).child(block).into_any_element();
                let room = size(
                    AvailableSpace::Definite(bounds.size.width),
                    AvailableSpace::MinContent,
                );
                let now = block.layout_as_root(room, window, cx).height;
                block.prepaint_at(point(bounds.left(), top), window, cx);
                self.drawn.push(block);
                let mut heights = self.heights.borrow_mut();
                heights.drawn += 1;
                if (now - tall).abs() > slack {
                    // It is not what it was, for a reason nobody has told of: it is not relied on again.
                    heights.set(ix, Height::Never);
                    drop(heights);
                    window.request_animation_frame();
                }
            }
            top = bottom;
        }
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        _: Bounds<Pixels>,
        _: &mut (),
        _: &mut (),
        window: &mut Window,
        cx: &mut App,
    ) {
        for block in &mut self.drawn {
            block.paint(window, cx);
        }
    }
}
