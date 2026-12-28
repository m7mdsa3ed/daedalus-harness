use crate::{
    AnyElement, AnyEntity, AnyWeakEntity, App, AvailableSpace, Bounds, ContentMask, Context,
    Element, ElementId, Entity, EntityId, GlobalElementId, InspectorElementId, IntoElement,
    LayoutId, PaintIndex, Pixels, Point, PrepaintStateIndex, Render, RenderOnce, ScaledPixels,
    SideFade, Size, Style, StyleRefinement, TextStyle, WeakEntity,
};
use crate::{Empty, Enclosing, Window};
use anyhow::Result;
use gpui_util::collections::FxHashSet;
use refineable::Refineable;
use smallvec::SmallVec;
use std::mem;
use std::{
    any::{TypeId, type_name},
    fmt,
    ops::Range,
};

/// A dynamically-typed view handle that can be downcast to a specific `Entity<V>`.
///
/// This is the type-erased counterpart to [`ViewElement`]: it holds an entity plus
/// a function pointer to its render, and is itself a [`View`], so embedding it as an
/// element goes through the same [`ViewElement`] machinery as any other view.
#[derive(Clone, Debug)]
pub struct AnyView {
    entity: AnyEntity,
    render: fn(&AnyView, &mut Window, &mut App) -> AnyElement,
    view_type_name: &'static str,
}

impl<V: Render> From<Entity<V>> for AnyView {
    fn from(value: Entity<V>) -> Self {
        AnyView {
            entity: value.into_any(),
            render: any_view::render::<V>,
            view_type_name: type_name::<V>(),
        }
    }
}

impl AnyView {
    /// Embed this view as a cached [`ViewElement`] laid out at `style`.
    ///
    /// The rendered subtree is recycled from the previous frame unless
    /// [Context::notify] was called on the backing entity since it was rendered
    /// (or [Window::refresh] is called, which ignores caching).
    pub fn cached(self, style: StyleRefinement) -> ViewElement<AnyView> {
        self.into_element().cached(style)
    }

    /// Not in upstream: [`Self::cached`], and kept as [`Entity::kept`] is.
    pub fn kept(self, style: StyleRefinement) -> ViewElement<AnyView> {
        let mut element = self.cached(style);
        element.kept = true;
        element
    }

    /// Convert this to a weak handle.
    pub fn downgrade(&self) -> AnyWeakView {
        AnyWeakView {
            entity: self.entity.downgrade(),
            render: self.render,
            view_type_name: self.view_type_name,
        }
    }

    /// Convert this to a [Entity] of a specific type.
    /// If this handle does not contain a view of the specified type, returns itself in an `Err` variant.
    pub fn downcast<T: 'static>(self) -> Result<Entity<T>, Self> {
        match self.entity.downcast() {
            Ok(entity) => Ok(entity),
            Err(entity) => Err(Self {
                entity,
                render: self.render,
                view_type_name: self.view_type_name,
            }),
        }
    }

    /// Gets the [TypeId] of the underlying view.
    pub fn entity_type(&self) -> TypeId {
        self.entity.entity_type
    }

    /// The [`EntityId`] of this view.
    pub fn entity_id(&self) -> EntityId {
        self.entity.entity_id()
    }
}

impl PartialEq for AnyView {
    fn eq(&self, other: &Self) -> bool {
        self.entity == other.entity
    }
}

impl Eq for AnyView {}

/// `AnyView` is the type-erased [`View`]: its `render` is a function pointer rather
/// than a concrete type, but it participates in the reactive graph exactly like any
/// other view via [`ViewElement`].
impl View for AnyView {
    fn entity_id(&self) -> Option<EntityId> {
        Some(self.entity.entity_id())
    }

    #[cfg(not(gpui_hot_reload))]
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        (self.render)(&self, window, cx)
    }

    // The stored function pointer was captured from the original binary, so it must be looked up
    // in the jump table to reach the patched render.
    #[cfg(gpui_hot_reload)]
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        subsecond::HotFn::current(self.render).call((&self, window, cx))
    }
}

impl<V: 'static + Render> IntoElement for Entity<V> {
    type Element = ViewElement<Entity<V>>;

    fn into_element(self) -> Self::Element {
        ViewElement::with_type_name(self, type_name::<V>())
    }

    #[inline(never)]
    fn into_any_element(self) -> AnyElement {
        self.into_element().into_any()
    }
}

impl IntoElement for AnyView {
    type Element = ViewElement<AnyView>;

    fn into_element(self) -> Self::Element {
        let view_type_name = self.view_type_name;
        ViewElement::with_type_name(self, view_type_name)
    }
}

/// A weak, dynamically-typed view handle.
pub struct AnyWeakView {
    entity: AnyWeakEntity,
    render: fn(&AnyView, &mut Window, &mut App) -> AnyElement,
    view_type_name: &'static str,
}

impl AnyWeakView {
    /// Upgrade to a strong `AnyView` handle, if the view is still alive.
    pub fn upgrade(&self) -> Option<AnyView> {
        let entity = self.entity.upgrade()?;
        Some(AnyView {
            entity,
            render: self.render,
            view_type_name: self.view_type_name,
        })
    }
}

impl<V: 'static + Render> From<WeakEntity<V>> for AnyWeakView {
    fn from(view: WeakEntity<V>) -> Self {
        AnyWeakView {
            entity: view.into(),
            render: any_view::render::<V>,
            view_type_name: type_name::<V>(),
        }
    }
}

impl PartialEq for AnyWeakView {
    fn eq(&self, other: &Self) -> bool {
        self.entity == other.entity
    }
}

impl std::fmt::Debug for AnyWeakView {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AnyWeakView")
            .field("entity_id", &self.entity.entity_id)
            .finish_non_exhaustive()
    }
}

mod any_view {
    use crate::{AnyElement, AnyView, App, IntoElement, Render, Window};

    pub(crate) fn render<V: 'static + Render>(
        view: &AnyView,
        window: &mut Window,
        cx: &mut App,
    ) -> AnyElement {
        let view = view.clone().downcast::<V>().unwrap();
        // Record the view's Render type name so the accessibility debug dump can
        // attribute nodes to the view that produced them.
        #[cfg(debug_assertions)]
        window
            .a11y
            .view_type_names
            .insert(view.entity_id(), std::any::type_name::<V>());
        view.update(cx, |view, cx| view.render(window, cx).into_any_element())
    }
}

/// A renderable that participates in GPUI's reactive graph — the unifying model
/// behind [`Render`] and [`RenderOnce`].
///
/// When `entity_id()` returns `Some`, that id becomes the view's identity: it gets
/// a unique element-id space (so internal `use_state` / `.id(..)` never collide
/// across siblings) and `cx.notify()` on that entity re-renders only this view's
/// subtree. `None` behaves like a stateless component.
///
/// You rarely implement `View` directly. `Entity<T: Render>` and any `T: RenderOnce`
/// get a blanket impl below; implement it by hand only when a component needs both
/// parent-supplied props *and* a backing entity for identity.
pub trait View: 'static + Sized {
    /// This view's identity, if it has one. A view typically holds the backing
    /// entity as a field and returns its [`EntityId`] here.
    ///
    /// The id becomes this view's [`ElementId`], so two views keyed on the same
    /// entity must not be rendered at the same position in the element tree
    /// (e.g. as siblings under the same parent): their internal element state
    /// (`use_state`, scroll offsets, etc.) would silently collide. Nesting is
    /// fine — the id is scoped by the parent path.
    fn entity_id(&self) -> Option<EntityId>;

    /// Render this view into an element tree, consuming `self`.
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement;
}

/// A stateless component (`RenderOnce`) is a `View` with no identity.
impl<T: RenderOnce> View for T {
    fn entity_id(&self) -> Option<EntityId> {
        None
    }

    #[inline]
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        RenderOnce::render(self, window, cx)
    }
}

/// An entity that renders itself (`Render`) is a `View` keyed on its own id.
impl<T: Render> View for Entity<T> {
    fn entity_id(&self) -> Option<EntityId> {
        Some(Entity::entity_id(self))
    }

    #[inline]
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        self.update(cx, |this, cx| {
            Render::render(this, window, cx).into_any_element()
        })
    }
}

impl<T: Render> Entity<T> {
    /// Embed this entity as a cached [`ViewElement`] laid out at `style`.
    ///
    /// The rendered subtree is reused until the entity is notified (or the
    /// cached bounds / text style change). Caching requires a definite size:
    /// a cached view is laid out from `style` and is *not* measured from its
    /// contents. Use [`ViewElement::new`] (or `.child(entity)`) for the
    /// uncached case.
    #[track_caller]
    pub fn cached(self, style: StyleRefinement) -> ViewElement<Entity<T>> {
        ViewElement::with_type_name(self, type_name::<T>()).cached(style)
    }

    /// Not in upstream: [`Self::cached`], and it stays as it was drawn when a cached view it is in is
    /// drawn again. The view has to notify for everything it shows, what it is told by the one it
    /// is in included.
    #[track_caller]
    pub fn kept(self, style: StyleRefinement) -> ViewElement<Entity<T>> {
        let mut element = self.cached(style);
        element.kept = true;
        element
    }
}

impl<V: View> ViewElement<V> {
    /// Not in upstream: while this is on, a cached view that only comes to stand somewhere else is moved
    /// there as it was drawn, and so are the ones in it. What it told itself of its place while it was drawn
    /// is old until it is off, when everything that was moved is drawn anew. For a movement, not for good.
    pub fn slides(mut self, slides: bool) -> Self {
        self.slides = slides;
        self
    }
}

/// The element type for [`View`] implementations. Wraps a `View` and hooks it
/// into layout, prepaint, and paint. Constructed via [`ViewElement::new`].
#[doc(hidden)]
pub struct ViewElement<V: View> {
    view: Option<V>,
    entity_id: Option<EntityId>,
    cached_style: Option<StyleRefinement>,
    kept: bool,
    slides: bool,
    #[cfg(feature = "profiler")]
    view_type_name: &'static str,
    #[cfg(debug_assertions)]
    source: &'static core::panic::Location<'static>,
}

impl<V: View> ViewElement<V> {
    /// Wrap a [`View`] as an element.
    #[track_caller]
    pub fn new(view: V) -> Self {
        Self::with_type_name(view, type_name::<V>())
    }

    /// Wraps a view whose draw time profiling attributes to `view_type_name`,
    /// such as an entity's type rather than [`Entity`]'s.
    #[track_caller]
    #[cfg_attr(not(feature = "profiler"), expect(unused_variables))]
    pub(crate) fn with_type_name(view: V, view_type_name: &'static str) -> Self {
        let entity_id = view.entity_id();
        ViewElement {
            entity_id,
            cached_style: None,
            kept: false,
            slides: false,
            #[cfg(feature = "profiler")]
            view_type_name,
            view: Some(view),
            #[cfg(debug_assertions)]
            source: core::panic::Location::caller(),
        }
    }

    /// Enable caching of this view's rendered subtree, laid out at `style`.
    /// The composer supplies the layout style because caching skips rendering
    /// the contents to measure them.
    ///
    /// Crate-private on purpose: caching is only sound for entity-backed views,
    /// where [`Context::notify`] is the contract that busts the cache. A stateless
    /// view has no such contract, so a frozen subtree could never be invalidated.
    /// Reach this through [`Entity::cached`] or [`AnyView::cached`], which are
    /// entity-backed by construction.
    pub(crate) fn cached(mut self, style: StyleRefinement) -> Self {
        self.cached_style = Some(style);
        self
    }
}

struct ViewElementState {
    /// Not in upstream: the draw the ranges below were last true in.
    drawn: u64,
    /// Not in upstream: the draw its contents are from.
    rendered: u64,
    /// Not in upstream: the contents of the cached view around it that it was drawn with, by the draw they
    /// are from, and where that view began then.
    within: Option<(u64, PrepaintStateIndex, PaintIndex)>,
    prepaint_range: Range<PrepaintStateIndex>,
    paint_range: Range<PaintIndex>,
    cache_key: ViewElementCacheKey,
    /// Not in upstream: where it was when its contents were drawn, how far from there they are by now, and
    /// how far of that they went in this frame.
    origin: Point<Pixels>,
    slid: Point<ScaledPixels>,
    step: Point<ScaledPixels>,
    /// The entities the view accessed while it was last drawn, in any phase,
    /// restored when its prepaint is reused so the window stays subscribed.
    accessed_entities: FxHashSet<EntityId>,
}

impl ViewElementState {
    /// Not in upstream: where it is in the frame before. While the view around it was drawn from cache nobody
    /// moved its ranges along, but it is still in the same place in that view. The last of the three is how far
    /// it was slid with that view.
    fn place(
        &self,
        window: &Window,
    ) -> Option<(Range<PrepaintStateIndex>, Range<PaintIndex>, Point<ScaledPixels>)> {
        if self.drawn + 1 == window.draws {
            return Some((
                self.prepaint_range.clone(),
                self.paint_range.clone(),
                Point::default(),
            ));
        }
        let (drawn_with, prepaint, paint) = self.within.as_ref()?;
        let (rendered, to_prepaint, to_paint, slid) = window.enclosing.as_ref()?.was.as_ref()?;
        (drawn_with == rendered).then_some(())?;
        Some((
            PrepaintStateIndex::carry(&self.prepaint_range, prepaint, to_prepaint)?,
            PaintIndex::carry(&self.paint_range, paint, to_paint)?,
            *slid,
        ))
    }

    /// Not in upstream: how far its contents have to go from where they are in the frame before, or nothing
    /// when they have to be drawn again.
    fn way(
        &self,
        bounds: Bounds<Pixels>,
        content_mask: &ContentMask<Pixels>,
        slides: bool,
        (prepaint, paint, carried): &(
            Range<PrepaintStateIndex>,
            Range<PaintIndex>,
            Point<ScaledPixels>,
        ),
        window: &Window,
    ) -> Option<Point<ScaledPixels>> {
        let (was, here) = (&self.cache_key, self.slid + *carried);
        let nowhere = Point::default();
        if was.bounds == bounds && was.content_mask == *content_mask && here == nowhere {
            return Some(nowhere);
        }
        let near = |a: Pixels, b: Pixels| (a - b).abs() < Pixels(0.01);
        // What of it is in sight, from its own corner.
        let seen = |bounds: Bounds<Pixels>, mask: &ContentMask<Pixels>| {
            let seen = bounds.intersect(&mask.bounds);
            Bounds::new(seen.origin - bounds.origin, seen.size)
        };
        let (old, new) = (seen(was.bounds, &was.content_mask), seen(bounds, content_mask));
        let same = near(was.bounds.size.width, bounds.size.width)
            && near(was.bounds.size.height, bounds.size.height)
            && near(old.origin.x, new.origin.x)
            && near(old.origin.y, new.origin.y)
            && near(old.size.width, new.size.width)
            && near(old.size.height, new.size.height);
        if !slides || !same {
            return None;
        }
        // Whole pixels, or every letter would have to be drawn for its new place between two of them.
        let scale = window.scale_factor();
        let far = (bounds.origin - self.origin).map(|far| ScaledPixels((far.0 * scale).round()));
        let step = far - here;
        (step == nowhere || window.can_slide(prepaint, paint)).then_some(step)
    }
}

struct ViewElementCacheKey {
    bounds: Bounds<Pixels>,
    content_mask: ContentMask<Pixels>,
    text_style: TextStyle,
    opacity: f32,
    side_fades: SmallVec<[SideFade; 2]>,
}

#[cfg(not(gpui_hot_reload))]
#[inline]
fn render_view<V: View>(view: V, window: &mut Window, cx: &mut App) -> AnyElement {
    view.render(window, cx).into_any_element()
}

/// Every view and component render passes through this hot-patchable boundary, so the
/// patched code for that render and everything it calls runs on the next frame.
#[cfg(gpui_hot_reload)]
fn render_view<V: View>(view: V, window: &mut Window, cx: &mut App) -> AnyElement {
    #[inline(never)]
    fn render_view_impl<V: View>(view: V, window: &mut Window, cx: &mut App) -> AnyElement {
        view.render(window, cx).into_any_element()
    }

    subsecond::HotFn::current(render_view_impl::<V>).call((view, window, cx))
}

impl<V: View> Element for ViewElement<V> {
    type RequestLayoutState = Option<AnyElement>;
    type PrepaintState = Option<AnyElement>;

    fn id(&self) -> Option<ElementId> {
        self.entity_id.map(ElementId::View)
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        #[cfg(debug_assertions)]
        return Some(self.source);

        #[cfg(not(debug_assertions))]
        return None;
    }

    fn request_layout(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, Self::RequestLayoutState) {
        if let Some(entity_id) = self.entity_id {
            // Stateful path: create a reactive boundary.
            #[cfg(feature = "profiler")]
            let start = window.window_profiler.begin_view();
            let view = &mut self.view;
            let layout = request_layout_view(
                entity_id,
                self.cached_style.as_ref(),
                window,
                cx,
                &mut |window, cx| render_view(view.take().unwrap(), window, cx),
            );
            #[cfg(feature = "profiler")]
            window.window_profiler.end_view(
                start,
                self.view_type_name,
                crate::profiler::ViewPhase::RequestLayout,
            );
            layout
        } else {
            // Stateless path: isolate subtree via type name (no entity identity).
            request_layout_component(type_name::<V>(), window, cx, &mut |window, cx| {
                render_view(self.view.take().unwrap(), window, cx)
            })
        }
    }

    fn prepaint(
        &mut self,
        global_id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        element: &mut Self::RequestLayoutState,
        window: &mut Window,
        cx: &mut App,
    ) -> Option<AnyElement> {
        if let Some(entity_id) = self.entity_id {
            // Stateful path.
            #[cfg(feature = "profiler")]
            let start = window.window_profiler.begin_view();
            let prepainted = prepaint_view(
                entity_id,
                global_id,
                bounds,
                self.kept,
                self.slides,
                element,
                window,
                cx,
                &mut |window, cx| render_view(self.view.take().unwrap(), window, cx),
            );
            #[cfg(feature = "profiler")]
            window.window_profiler.end_view(
                start,
                self.view_type_name,
                crate::profiler::ViewPhase::Prepaint,
            );
            prepainted
        } else {
            // Stateless path: just prepaint the element.
            prepaint_component(type_name::<V>(), element, window, cx)
        }
    }

    fn paint(
        &mut self,
        global_id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        _bounds: Bounds<Pixels>,
        _request_layout: &mut Self::RequestLayoutState,
        element: &mut Self::PrepaintState,
        window: &mut Window,
        cx: &mut App,
    ) {
        if let Some(entity_id) = self.entity_id {
            // Stateful path.
            #[cfg(feature = "profiler")]
            let start = window.window_profiler.begin_view();
            paint_view(
                entity_id,
                self.cached_style.is_some(),
                global_id,
                element,
                window,
                cx,
            );
            #[cfg(feature = "profiler")]
            window.window_profiler.end_view(
                start,
                self.view_type_name,
                crate::profiler::ViewPhase::Paint,
            );
        } else {
            // Stateless path: just paint the element.
            paint_component(std::any::type_name::<V>(), element, window, cx);
        }
    }
}

/// A view that renders nothing
pub struct EmptyView;

impl Render for EmptyView {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        Empty
    }
}

#[inline(never)]
fn request_layout_view(
    entity_id: EntityId,
    cached_style: Option<&StyleRefinement>,
    window: &mut Window,
    cx: &mut App,
    render: &mut dyn FnMut(&mut Window, &mut App) -> AnyElement,
) -> (LayoutId, Option<AnyElement>) {
    window.with_rendered_view(entity_id, |window| {
        let caching_disabled = window.is_inspector_picking(cx);
        match cached_style {
            Some(style) if !caching_disabled => {
                let mut root_style = Style::default();
                root_style.refine(style);
                let layout_id = window.request_layout(root_style, None, cx);
                (layout_id, None)
            }
            _ => {
                let mut element = render(window, cx);
                let layout_id = element.request_layout(window, cx);
                (layout_id, Some(element))
            }
        }
    })
}

#[inline(never)]
fn request_layout_component(
    name: &'static str,
    window: &mut Window,
    cx: &mut App,
    render: &mut dyn FnMut(&mut Window, &mut App) -> AnyElement,
) -> (LayoutId, Option<AnyElement>) {
    window.with_id(ElementId::from(name), |window| {
        let mut element = render(window, cx);
        let layout_id = element.request_layout(window, cx);
        (layout_id, Some(element))
    })
}

#[inline(never)]
fn prepaint_view(
    entity_id: EntityId,
    global_id: Option<&GlobalElementId>,
    bounds: Bounds<Pixels>,
    kept: bool,
    slides: bool,
    element: &mut Option<AnyElement>,
    window: &mut Window,
    cx: &mut App,
    render: &mut dyn FnMut(&mut Window, &mut App) -> AnyElement,
) -> Option<AnyElement> {
    window.set_view_id(entity_id);
    window.with_rendered_view(entity_id, |window| {
        if let Some(mut element) = element.take() {
            element.prepaint(window, cx);
            return Some(element);
        }

        window.with_element_state::<ViewElementState, _>(
            global_id.unwrap(),
            |element_state, window| {
                let content_mask = window.content_mask();
                let text_style = window.text_style();
                let opacity = window.element_opacity();
                let side_fades = window.next_frame.scene.side_fades.clone();

                let place = element_state.as_ref().and_then(|state| state.place(window));
                let within = window
                    .enclosing
                    .as_ref()
                    .map(|view| (view.rendered, view.prepaint.clone(), PaintIndex::default()));

                // Opacity is compared by bits so that a NaN opacity still matches itself
                // and the view keeps using its cache.
                let last = element_state.as_ref().map(|state| state.rendered);
                let slides = slides || window.enclosing.as_ref().is_some_and(|view| view.slides);
                let ranges = place.clone().or_else(|| {
                    let state = element_state.as_ref().filter(|_| !window.rerendering)?;
                    Some((
                        state.prepaint_range.clone(),
                        state.paint_range.clone(),
                        Point::default(),
                    ))
                });
                let step = element_state
                    .as_ref()
                    .zip(ranges.as_ref())
                    .and_then(|(state, ranges)| {
                        state.way(bounds, &content_mask, slides, ranges, window)
                    });
                let slid = element_state.as_ref().map_or(Point::default(), |state| state.slid);
                if let Some(mut element_state) = element_state
                    && element_state.cache_key.text_style == text_style
                    && element_state.cache_key.opacity.to_bits() == opacity.to_bits()
                    && element_state.cache_key.side_fades == side_fades
                    && !window.dirty_views.contains(&entity_id)
                    && !window.refreshing
                    && (!window.rerendering || kept)
                    && let Some((prepaint_range, paint_range, carried)) = ranges
                    && let Some(step) = step
                {
                    element_state.drawn = window.draws;
                    element_state.within = within;
                    element_state.paint_range = paint_range;
                    element_state.slid = element_state.slid + carried + step;
                    element_state.step = step;
                    element_state.cache_key.bounds = bounds;
                    element_state.cache_key.content_mask = content_mask;
                    let prepaint_start = window.prepaint_index();
                    window.reuse_prepaint(prepaint_range, step);
                    cx.entities
                        .extend_accessed(element_state.accessed_entities.iter().copied());
                    let prepaint_end = window.prepaint_index();
                    element_state.prepaint_range = prepaint_start..prepaint_end;

                    return (None, element_state);
                }

                let rerendering = mem::replace(&mut window.rerendering, true);
                let prepaint_start = window.prepaint_index();
                let enclosing = window.enclosing.replace(Enclosing {
                    rendered: window.draws,
                    bounds,
                    prepaint: prepaint_start.clone(),
                    paint: PaintIndex::default(),
                    was: last
                        .zip(place)
                        .map(|(rendered, (prepaint, paint, carried))| {
                            (rendered, prepaint, paint, slid + carried)
                        }),
                    slides,
                });
                let (element, accessed_entities) = cx.detect_accessed_entities(|cx| {
                    let mut element = render(window, cx);
                    element.layout_as_root(Size::<AvailableSpace>::from(bounds.size), window, cx);
                    element.prepaint_at(bounds.origin, window, cx);
                    element
                });

                let prepaint_end = window.prepaint_index();
                window.rerendering = rerendering;
                window.enclosing = enclosing;

                (
                    Some(element),
                    ViewElementState {
                        drawn: window.draws,
                        rendered: window.draws,
                        within,
                        origin: bounds.origin,
                        slid: Point::default(),
                        step: Point::default(),
                        accessed_entities,
                        prepaint_range: prepaint_start..prepaint_end,
                        paint_range: PaintIndex::default()..PaintIndex::default(),
                        cache_key: ViewElementCacheKey {
                            bounds,
                            content_mask,
                            text_style,
                            opacity,
                            side_fades,
                        },
                    },
                )
            },
        )
    })
}

#[inline(never)]
fn prepaint_component(
    name: &'static str,
    element: &mut Option<AnyElement>,
    window: &mut Window,
    cx: &mut App,
) -> Option<AnyElement> {
    window.with_id(ElementId::from(name), |window| {
        element.as_mut().unwrap().prepaint(window, cx);
    });
    Some(element.take().unwrap())
}

#[inline(never)]
fn paint_view(
    entity_id: EntityId,
    cached: bool,
    global_id: Option<&GlobalElementId>,
    element: &mut Option<AnyElement>,
    window: &mut Window,
    cx: &mut App,
) {
    window.with_rendered_view(entity_id, |window| {
        let caching_disabled = window.is_inspector_picking(cx);
        if cached && !caching_disabled {
            window.with_element_state::<ViewElementState, _>(
                global_id.unwrap(),
                |element_state, window| {
                    let mut element_state = element_state.unwrap();

                    let paint_start = window.paint_index();
                    let opacity = window.element_opacity();
                    if let Some((drawn_with, _, paint)) = &mut element_state.within
                        && let Some(view) = &window.enclosing
                        && view.rendered == *drawn_with
                    {
                        *paint = view.paint.clone();
                    } else {
                        element_state.within = None;
                    }

                    // Prepaint can only predict the opacity paint applies: an ancestor's
                    // hover or drag-over style depends on this frame's hit test, which
                    // isn't known until prepaint finishes. The key records what was
                    // actually painted, and output replayed under a different opacity is
                    // redrawn on the next frame.
                    if let Some(element) = element {
                        let rerendering = mem::replace(&mut window.rerendering, true);
                        let enclosing = window.enclosing.replace(Enclosing {
                            rendered: element_state.rendered,
                            bounds: element_state.cache_key.bounds,
                            prepaint: element_state.prepaint_range.start.clone(),
                            paint: paint_start.clone(),
                            was: None,
                            slides: false,
                        });
                        let ((), accessed_entities) =
                            cx.detect_accessed_entities(|cx| element.paint(window, cx));
                        element_state.accessed_entities.extend(accessed_entities);
                        window.rerendering = rerendering;
                        window.enclosing = enclosing;
                        element_state.cache_key.opacity = opacity;
                    } else {
                        window.reuse_paint(element_state.paint_range.clone(), element_state.step);
                        if element_state.cache_key.opacity.to_bits() != opacity.to_bits() {
                            window.request_animation_frame();
                        }
                    }

                    let paint_end = window.paint_index();
                    element_state.paint_range = paint_start..paint_end;

                    ((), element_state)
                },
            )
        } else {
            element.as_mut().unwrap().paint(window, cx);
        }
    });
}

#[inline(never)]
fn paint_component(
    name: &'static str,
    element: &mut Option<AnyElement>,
    window: &mut Window,
    cx: &mut App,
) {
    window.with_id(ElementId::Name(name.into()), |window| {
        element.as_mut().unwrap().paint(window, cx);
    });
}
