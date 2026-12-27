//! The Default theme: the numbers in client/src/index.css, in the colour space they are written in.

use crate::prefs::{self, ThemeChoice};
use gpui_kit::{
    AnyElement, App, Bounds, Element, ElementId, Global, GlobalElementId, Hsla, InspectorElementId, IntoElement, LayoutId, Pixels, Rgba, Window, WindowAppearance,
    base::TextViewDefaults,
    component::{Theme, ThemeMode},
};
use serde_json::Value;
use std::sync::{LazyLock, atomic::{AtomicBool, AtomicU32, Ordering}};

pub const FONT: &str = "Figtree";
pub const MONO: &str = "JetBrains Mono";

const ARABIC: &str = "IBM Plex Sans Arabic";

/// The face everything is set in. What it has no sign for (an arrow, a tick) comes from the code
/// face, and Arabic from a face of its own: a page has no fonts of the system's to fall back on.
pub fn face() -> gpui_kit::Font {
    gpui_kit::Font { fallbacks: Some(gpui_kit::FontFallbacks::from_fonts(vec![MONO.into(), ARABIC.into()])), ..gpui_kit::font(FONT) }
}
pub const SCRIPT: &str = "Kaushan Script";

/// The reader's text size, in hundredths. Every length in the app is said in this module's px, so
/// one number scales all of it together.
static SCALE: AtomicU32 = AtomicU32::new(100);
static DENSE: AtomicBool = AtomicBool::new(true);
static WIDE: AtomicU32 = AtomicU32::new(748);

pub fn scale() -> f32 {
    SCALE.load(Ordering::Relaxed) as f32 / 100.
}

pub fn px(n: f32) -> Pixels {
    gpui_kit::px(n * scale())
}

/// A length that depends on how close together the reader likes things: compact, or roomy.
pub fn fit(compact: f32, roomy: f32) -> Pixels {
    px(if DENSE.load(Ordering::Relaxed) { compact } else { roomy })
}

/// The body column, and the composer a gutter inside it.
pub fn chat_width() -> Pixels {
    px(WIDE.load(Ordering::Relaxed) as f32)
}
pub fn composer_width() -> Pixels {
    px(WIDE.load(Ordering::Relaxed) as f32 - 32.)
}
/// The row along the top. A phone's holds keys for a finger, which float over the page.
pub fn header_h() -> Pixels {
    if crate::ui::narrow() { px(48.) } else { fit(38., 40.) }
}

#[derive(Clone, Copy)]
pub struct Oklab {
    l: f32,
    a: f32,
    b: f32,
    alpha: f32,
}

pub fn oklch(l: f32, c: f32, h: f32) -> Hsla {
    let h = h.to_radians();
    from_oklab(Oklab { l, a: c * h.cos(), b: c * h.sin(), alpha: 1.0 })
}

fn gray(l: f32) -> Hsla {
    oklch(l, 0., 0.)
}

fn from_oklab(c: Oklab) -> Hsla {
    let l = (c.l + 0.396_337_78 * c.a + 0.215_803_76 * c.b).powi(3);
    let m = (c.l - 0.105_561_346 * c.a - 0.063_854_17 * c.b).powi(3);
    let s = (c.l - 0.089_484_18 * c.a - 1.291_485_5 * c.b).powi(3);
    let gamma = |x: f32| {
        let x = x.clamp(0., 1.);
        if x <= 0.003_130_8 { 12.92 * x } else { 1.055 * x.powf(1. / 2.4) - 0.055 }
    };
    Rgba {
        r: gamma(4.076_741_7 * l - 3.307_711_6 * m + 0.230_969_94 * s),
        g: gamma(-1.268_438 * l + 2.609_757_4 * m - 0.341_319_4 * s),
        b: gamma(-0.004_196_086 * l - 0.703_418_6 * m + 1.707_614_7 * s),
        a: c.alpha,
    }
    .into()
}

fn to_oklab(color: Hsla) -> Oklab {
    let c: Rgba = color.into();
    let linear = |x: f32| if x <= 0.040_45 { x / 12.92 } else { ((x + 0.055) / 1.055).powf(2.4) };
    let (r, g, b) = (linear(c.r), linear(c.g), linear(c.b));
    let l = (0.412_221_47 * r + 0.536_332_54 * g + 0.051_445_995 * b).cbrt();
    let m = (0.211_903_5 * r + 0.680_699_5 * g + 0.107_396_96 * b).cbrt();
    let s = (0.088_302_46 * r + 0.281_718_84 * g + 0.629_978_7 * b).cbrt();
    Oklab {
        l: 0.210_454_26 * l + 0.793_617_8 * m - 0.004_072_047 * s,
        a: 1.977_998_5 * l - 2.428_592_2 * m + 0.450_593_7 * s,
        b: 0.025_904_037 * l + 0.782_771_77 * m - 0.808_675_77 * s,
        alpha: c.a,
    }
}

/// `color-mix(in oklab, a pct%, b)`.
pub fn mix(a: Hsla, pct: f32, b: Hsla) -> Hsla {
    let (x, y, t) = (to_oklab(a), to_oklab(b), pct / 100.);
    let alpha = x.alpha * t + y.alpha * (1. - t);
    if alpha <= 0. {
        return Hsla::transparent_black();
    }
    let blend = |p: f32, q: f32| (p * x.alpha * t + q * y.alpha * (1. - t)) / alpha;
    from_oklab(Oklab { l: blend(x.l, y.l), a: blend(x.a, y.a), b: blend(x.b, y.b), alpha })
}

#[derive(Clone, Copy, PartialEq)]
pub struct Colors {
    pub dark: bool,
    pub background: Hsla,
    pub foreground: Hsla,
    pub card: Hsla,
    pub popover: Hsla,
    pub primary: Hsla,
    pub primary_fg: Hsla,
    pub muted: Hsla,
    pub muted_fg: Hsla,
    pub accent: Hsla,
    pub destructive: Hsla,
    pub success: Hsla,
    pub warning: Hsla,
    pub border: Hsla,
    pub input: Hsla,
    pub ring: Hsla,
    /// The frame around the page: the sidebar and the header band.
    pub chrome: Hsla,
    pub composer: Hsla,
    pub shelf: Hsla,
    pub hover: Hsla,
    pub kind_read: Hsla,
    pub kind_edit: Hsla,
    pub kind_delete: Hsla,
    pub kind_move: Hsla,
    pub kind_search: Hsla,
    pub kind_execute: Hsla,
    pub kind_think: Hsla,
    pub kind_fetch: Hsla,
    pub kind_switch: Hsla,
    pub kind_other: Hsla,
    pub kind_harness: Hsla,
    pub prose_code: Hsla,
    pub prose_strong: Hsla,
    pub prose_heading: Hsla,
    /// The one colour that means "this one": what is chosen, what is focused, what is live.
    pub tint: Hsla,
    /// Under a row in a panel, or a thumb in a track: a little above what it lies on.
    pub lift: Hsla,
    /// The hairline around what floats.
    pub rim: Hsla,
    /// A box to write in: a little below what it lies on.
    pub well: Hsla,
    /// What a dialog puts over the page.
    pub scrim: Hsla,
}

impl Colors {
    pub fn light() -> Self {
        let (background, foreground, muted, border) = (gray(1.), gray(0.145), gray(0.97), gray(0.922));
        Self {
            dark: false,
            background,
            foreground,
            card: gray(1.),
            popover: gray(1.),
            primary: gray(0.205),
            primary_fg: gray(0.985),
            muted,
            muted_fg: gray(0.556),
            accent: muted,
            destructive: oklch(0.577, 0.245, 27.325),
            success: oklch(0.627, 0.194, 149.214),
            warning: oklch(0.666, 0.179, 58.318),
            border,
            input: border,
            ring: gray(0.708),
            chrome: mix(foreground, 5., background),
            composer: background,
            shelf: mix(background, 96., foreground),
            hover: foreground.opacity(0.05),
            kind_read: oklch(0.609, 0.126, 221.723),
            kind_edit: oklch(0.646, 0.222, 41.116),
            kind_delete: oklch(0.577, 0.245, 27.325),
            kind_move: oklch(0.666, 0.179, 58.318),
            kind_search: oklch(0.546, 0.245, 262.881),
            kind_execute: oklch(0.596, 0.145, 163.225),
            kind_think: oklch(0.541, 0.281, 293.009),
            kind_fetch: oklch(0.6, 0.118, 184.704),
            kind_switch: oklch(0.511, 0.262, 276.966),
            kind_other: oklch(0.446, 0.043, 257.281),
            kind_harness: oklch(0.591, 0.293, 322.896),
            prose_code: oklch(0.5, 0.09, 172.),
            prose_strong: oklch(0.55, 0.12, 62.),
            prose_heading: oklch(0.47, 0.12, 268.),
            tint: gray(0.205),
            lift: foreground.opacity(0.055),
            rim: foreground.opacity(0.08),
            well: foreground.opacity(0.035),
            scrim: gray(0.),
        }
    }

    pub fn dark() -> Self {
        let (background, foreground, card, muted) = (gray(0.145), gray(0.985), gray(0.205), gray(0.269));
        let composer = gray(0.23);
        Self {
            dark: true,
            background,
            foreground,
            card,
            popover: card,
            primary: gray(0.922),
            primary_fg: gray(0.205),
            muted,
            muted_fg: gray(0.708),
            accent: muted,
            destructive: oklch(0.704, 0.191, 22.216),
            success: oklch(0.723, 0.219, 149.579),
            warning: oklch(0.828, 0.189, 84.429),
            border: gray(1.).opacity(0.1),
            input: gray(1.).opacity(0.15),
            ring: gray(0.556),
            chrome: mix(foreground, 4., background),
            composer,
            shelf: mix(composer, 44., background),
            hover: foreground.opacity(0.06),
            kind_read: oklch(0.789, 0.154, 211.53),
            kind_edit: oklch(0.75, 0.183, 55.934),
            kind_delete: oklch(0.704, 0.191, 22.216),
            kind_move: oklch(0.828, 0.189, 84.429),
            kind_search: oklch(0.707, 0.165, 254.624),
            kind_execute: oklch(0.765, 0.177, 163.223),
            kind_think: oklch(0.702, 0.183, 293.541),
            kind_fetch: oklch(0.777, 0.152, 181.912),
            kind_switch: oklch(0.673, 0.182, 276.935),
            kind_other: oklch(0.704, 0.04, 256.788),
            kind_harness: oklch(0.74, 0.238, 322.16),
            prose_code: oklch(0.83, 0.08, 172.),
            prose_strong: oklch(0.84, 0.1, 78.),
            prose_heading: oklch(0.8, 0.085, 268.),
            tint: gray(0.922),
            lift: foreground.opacity(0.08),
            rim: foreground.opacity(0.1),
            well: foreground.opacity(0.045),
            scrim: gray(0.),
        }
    }

    /// Part of the way from one palette to another.
    fn between(&self, to: &Self, t: f32) -> Self {
        let mix = |a: Hsla, b: Hsla| crate::ui::blend(a, b, t);
        Self {
            dark: to.dark,
            background: mix(self.background, to.background),
            foreground: mix(self.foreground, to.foreground),
            card: mix(self.card, to.card),
            popover: mix(self.popover, to.popover),
            primary: mix(self.primary, to.primary),
            primary_fg: mix(self.primary_fg, to.primary_fg),
            muted: mix(self.muted, to.muted),
            muted_fg: mix(self.muted_fg, to.muted_fg),
            accent: mix(self.accent, to.accent),
            destructive: mix(self.destructive, to.destructive),
            success: mix(self.success, to.success),
            warning: mix(self.warning, to.warning),
            border: mix(self.border, to.border),
            input: mix(self.input, to.input),
            ring: mix(self.ring, to.ring),
            chrome: mix(self.chrome, to.chrome),
            composer: mix(self.composer, to.composer),
            shelf: mix(self.shelf, to.shelf),
            hover: mix(self.hover, to.hover),
            kind_read: mix(self.kind_read, to.kind_read),
            kind_edit: mix(self.kind_edit, to.kind_edit),
            kind_delete: mix(self.kind_delete, to.kind_delete),
            kind_move: mix(self.kind_move, to.kind_move),
            kind_search: mix(self.kind_search, to.kind_search),
            kind_execute: mix(self.kind_execute, to.kind_execute),
            kind_think: mix(self.kind_think, to.kind_think),
            kind_fetch: mix(self.kind_fetch, to.kind_fetch),
            kind_switch: mix(self.kind_switch, to.kind_switch),
            kind_other: mix(self.kind_other, to.kind_other),
            kind_harness: mix(self.kind_harness, to.kind_harness),
            prose_code: mix(self.prose_code, to.prose_code),
            prose_strong: mix(self.prose_strong, to.prose_strong),
            prose_heading: mix(self.prose_heading, to.prose_heading),
            tint: mix(self.tint, to.tint),
            lift: mix(self.lift, to.lift),
            rim: mix(self.rim, to.rim),
            well: mix(self.well, to.well),
            scrim: mix(self.scrim, to.scrim),
        }
    }

    pub fn kind(&self, kind: &str) -> Hsla {
        match kind {
            "read" => self.kind_read,
            "edit" => self.kind_edit,
            "delete" => self.kind_delete,
            "move" => self.kind_move,
            "search" => self.kind_search,
            "execute" => self.kind_execute,
            "think" => self.kind_think,
            "fetch" => self.kind_fetch,
            "switch_mode" => self.kind_switch,
            "harness" => self.kind_harness,
            _ => self.kind_other,
        }
    }
}

/// `#rrggbb`, `rgb(...)`, `rgba(...)` and `oklch(...)`: what a theme's tokens are written in.
pub fn css(text: &str) -> Option<Hsla> {
    let text = text.trim();
    if let Some(hex) = text.strip_prefix('#') {
        let wide: String = if hex.len() == 3 { hex.chars().flat_map(|c| [c, c]).collect() } else { hex.into() };
        let n = u32::from_str_radix(wide.get(..6)?, 16).ok()?;
        let alpha = wide.get(6..8).and_then(|a| u32::from_str_radix(a, 16).ok()).map_or(1., |a| a as f32 / 255.);
        return Some(Hsla::from(gpui_kit::rgb(n)).opacity(alpha));
    }
    let (name, rest) = text.split_once('(')?;
    let numbers: Vec<f32> = rest
        .trim_end_matches(')')
        .split([',', ' ', '/'])
        .filter(|p| !p.is_empty())
        .filter_map(|p| match p.strip_suffix('%') {
            Some(p) => p.parse::<f32>().ok().map(|n| n / 100.),
            None => p.parse().ok(),
        })
        .collect();
    let alpha = numbers.get(3).copied().unwrap_or(1.);
    let [a, b, c] = *numbers.get(..3)? else { return None };
    match name.trim() {
        "rgb" | "rgba" => Some(Hsla::from(Rgba { r: a / 255., g: b / 255., b: c / 255., a: 1. }).opacity(alpha)),
        "oklch" => Some(oklch(a, b, c).opacity(alpha)),
        _ => None,
    }
}

/// The web client's built-in themes, written by scripts/themes.mjs from its own source.
pub static BUILTIN: LazyLock<Vec<Value>> = LazyLock::new(|| serde_json::from_str(include_str!("../assets/themes.json")).unwrap_or_default());

impl Colors {
    /// This palette with a theme's own tokens over it. What a theme does not name is derived from
    /// what it does, so a half-written one still holds together.
    pub fn wearing(mut self, tokens: &Value) -> Self {
        let get = |key: &str| tokens[key].as_str().and_then(css);
        let put = |slot: &mut Hsla, key: &str| {
            if let Some(color) = get(key) {
                *slot = color;
            }
        };
        put(&mut self.background, "background");
        put(&mut self.foreground, "foreground");
        put(&mut self.card, "card");
        put(&mut self.popover, "popover");
        put(&mut self.primary, "primary");
        put(&mut self.primary_fg, "primary-foreground");
        put(&mut self.muted, "muted");
        put(&mut self.muted_fg, "muted-foreground");
        put(&mut self.accent, "accent");
        put(&mut self.destructive, "destructive");
        put(&mut self.border, "border");
        put(&mut self.ring, "ring");
        self.input = get("input").unwrap_or(self.border);
        // A panel's colour is solid here even where the theme writes it over the page.
        self.popover = mix(self.popover.opacity(1.), 100., self.background);
        self.chrome = get("sidebar").unwrap_or_else(|| mix(self.foreground, if self.dark { 4. } else { 5. }, self.background));
        self.composer = get("composer").unwrap_or(if self.dark { mix(self.card, 92., self.foreground) } else { self.card });
        self.shelf = mix(self.composer, if self.dark { 44. } else { 96. }, if self.dark { self.background } else { self.foreground });
        self.hover = self.foreground.opacity(if self.dark { 0.06 } else { 0.05 });
        self.prose_code = get("prose-code").unwrap_or(self.prose_code);
        self.prose_strong = get("prose-strong").unwrap_or(self.prose_strong);
        self.prose_heading = get("prose-heading").unwrap_or(self.prose_heading);
        // Its accent is whichever of its two loud colours is one; a theme in greys chooses in ink.
        let vivid = |c: Hsla| {
            let c = to_oklab(c);
            c.a.hypot(c.b) > 0.04
        };
        self.tint = [self.primary, self.ring].into_iter().find(|c| vivid(*c)).unwrap_or(self.foreground);
        self.lift = self.foreground.opacity(if self.dark { 0.08 } else { 0.055 });
        self.rim = self.foreground.opacity(if self.dark { 0.1 } else { 0.08 });
        self.well = self.foreground.opacity(if self.dark { 0.045 } else { 0.035 });
        self.scrim = mix(self.background, if self.dark { 50. } else { 15. }, gray(0.));
        self
    }
}

fn named<'a>(id: &str, saved: &'a [Value]) -> Option<&'a Value> {
    BUILTIN.iter().chain(saved).find(|t| t["id"] == *id)
}

/// What a theme says beside its colours (`look`).
pub fn base_of(id: &str) -> Value {
    let saved: Vec<Value> = crate::platform::load_json("daedalus.themes").unwrap_or_default();
    named(id, &saved).map_or(Value::Null, |t| t["base"].clone())
}

/// The theme that is on: a built-in's id, or a saved one's.
fn worn(id: &str, dark: bool, saved: &[Value]) -> Colors {
    let base = if dark { Colors::dark() } else { Colors::light() };
    match named(id, saved) {
        Some(theme) => base.wearing(&theme[if dark { "dark" } else { "light" }]),
        None => base,
    }
}

/// What a theme looks like, without putting it on.
pub fn preview(theme: &Value, dark: bool) -> Colors {
    (if dark { Colors::dark() } else { Colors::light() }).wearing(&theme[if dark { "dark" } else { "light" }])
}

struct Palette(Colors);
impl Global for Palette {}

/// One palette on its way to becoming another.
struct Turning {
    from: Colors,
    to: Colors,
    since: web_time::Instant,
}
impl Global for Turning {}

const TURN: f32 = 0.42;

/// Take the palette a frame further. Said by the shell before it draws anything.
pub fn turn(window: &mut Window, cx: &mut App) {
    let Some(t) = cx.try_global::<Turning>() else { return };
    let at = (t.since.elapsed().as_secs_f32() / TURN).min(1.);
    let eased = at * at * (3. - 2. * at);
    let c = if at >= 1. { t.to } else { t.from.between(&t.to, eased) };
    cx.set_global(Palette(c));
    dress(&c, cx);
    if at >= 1. {
        cx.remove_global::<Turning>();
    } else {
        // Every view, not only the ones with something new to say.
        window.on_next_frame(|window, _| window.refresh());
    }
}

pub fn colors(cx: &App) -> Colors {
    cx.global::<Palette>().0
}

/// As lib/hue.ts hashes a name, so a project wears one colour in both clients.
pub fn hue_of(name: &str) -> f32 {
    name.encode_utf16().fold(0u32, |hue, unit| (hue * 31 + unit as u32) % 360) as f32
}

pub fn apply(window: Option<&mut Window>, cx: &mut App) {
    let system = window.as_ref().map_or_else(|| cx.window_appearance(), |w| w.appearance());
    let dark = match prefs::get(cx).theme {
        ThemeChoice::Light => false,
        ThemeChoice::Dark => true,
        ThemeChoice::System => matches!(system, WindowAppearance::Dark | WindowAppearance::VibrantDark),
    };
    let p = prefs::get(cx);
    SCALE.store(p.text_size.clamp(80, 140), Ordering::Relaxed);
    DENSE.store(p.compact, Ordering::Relaxed);
    WIDE.store(p.chat_width.clamp(560, 1400), Ordering::Relaxed);
    let id = p.color_theme.clone();
    // Saved themes live on the server, so the last one worn is kept here for the first frame.
    let saved: Vec<Value> = crate::platform::load_json("daedalus.themes").unwrap_or_default();
    let c = worn(&id, dark, &saved);
    let before = cx.try_global::<Palette>().map(|p| p.0).filter(|b| *b != c && !crate::motion::calm());
    match before {
        Some(from) => cx.set_global(Turning { from, to: c, since: web_time::Instant::now() }),
        None => cx.set_global(Palette(c)),
    }
    #[cfg(any(target_family = "wasm", target_os = "android"))]
    crate::web::ground(if crate::ui::narrow() { c.background } else { c.chrome });
    // The loading page's, which only a browser has.
    #[cfg(target_family = "wasm")]
    crate::web::keep_look(&worn(&id, false, &saved), &worn(&id, true, &saved));
    // The dark side first, to be kept; then the one that is on.
    let night = if dark { c } else { worn(&id, true, &saved) };
    Theme::change(ThemeMode::Dark, None, cx);
    dress(&night, cx);
    let kept = Night { colors: night, kit: Theme::global(cx).clone(), base: gpui_kit::base::Theme::global(cx), text: cx.global::<TextViewDefaults>().clone() };
    cx.set_global(kept);
    let mode = if dark { ThemeMode::Dark } else { ThemeMode::Light };
    Theme::change(mode, window, cx);
    dress(&before.unwrap_or(c), cx);
    cx.refresh_windows();
}

/// Kit's own controls in these colours.
fn dress(c: &Colors, cx: &mut App) {
    let c = *c;
    Theme::update(cx, |t| {
        t.font_family = FONT.into();
        t.mono_font_family = MONO.into();
        t.font_size = px(14.);
        t.mono_font_size = px(12.5);
        t.radius = px(8.);
        t.radius_lg = px(12.);
        t.focus_ring = false;
        let k = &mut t.colors;
        k.background = c.background;
        k.foreground = c.foreground;
        k.border = c.border;
        k.input = c.input;
        k.ring = c.ring;
        k.primary = c.primary;
        k.primary_hover = c.primary.opacity(0.9);
        k.primary_active = c.primary.opacity(0.8);
        k.primary_foreground = c.primary_fg;
        k.secondary = c.muted;
        k.secondary_hover = c.muted;
        k.secondary_foreground = c.foreground;
        k.muted = c.muted;
        k.muted_foreground = c.muted_fg;
        k.accent = c.accent;
        k.accent_foreground = c.foreground;
        k.popover = c.popover;
        k.popover_foreground = c.foreground;
        k.danger = c.destructive;
        k.success = c.success;
        k.link = c.foreground;
        k.link_hover = c.foreground;
        k.caret = c.tint;
        k.selection = c.tint.opacity(0.26);
        k.list = c.background;
        k.list_hover = c.hover;
        k.list_active = c.accent;
        k.scrollbar = Hsla::transparent_black();
        k.scrollbar_thumb = c.foreground.opacity(0.18);
        k.scrollbar_thumb_hover = c.foreground.opacity(0.28);
        k.skeleton = c.muted;
        k.table_head = c.muted.opacity(0.5);
        k.table_head_foreground = c.muted_fg;
        k.slider_bar = c.tint;
        k.slider_thumb = gpui_kit::white();
        k.progress_bar = c.tint;
        let code = std::sync::Arc::make_mut(&mut t.highlight_theme);
        // The numbers beside a file stand on the page like the file does.
        code.style.editor_gutter_background = Some(c.background);
        code.style.syntax = syntax(&c);
    });
    tint_prose(&c);
}

fn tint_prose(c: &Colors) {
    use gpui_kit::base::text::{ProseTints, set_prose_tints};
    set_prose_tints(Some(ProseTints { ink: c.foreground, heading: c.prose_heading, strong: c.prose_strong, marker: c.prose_strong }));
}

/// The dark side of the theme that is on, for what is dark over a light page too.
struct Night {
    colors: Colors,
    kit: Theme,
    base: gpui_kit::base::Theme,
    text: TextViewDefaults,
}
impl Global for Night {}

/// Put the dark side on in place of the page's colours, or take it off again: every call is answered
/// by a second one before anything else is drawn. Colours are looked up all over, by Kit's controls
/// as well, so they are exchanged where they are looked up.
pub fn exchange(cx: &mut App) {
    if !cx.has_global::<Night>() {
        return;
    }
    let mut night = cx.remove_global::<Night>();
    std::mem::swap(&mut night.colors, &mut cx.global_mut::<Palette>().0);
    std::mem::swap(&mut night.kit, cx.global_mut::<Theme>());
    std::mem::swap(&mut night.base, cx.global_mut::<gpui_kit::base::Theme>());
    std::mem::swap(&mut night.text, cx.global_mut::<TextViewDefaults>());
    cx.set_global(night);
    tint_prose(&colors(cx));
}

/// Something drawn in the dark side of the theme. What it is made of asks for its colours while it
/// is laid out and painted, so they are exchanged for each of those.
pub struct Dark(AnyElement);

pub fn dark(child: impl IntoElement) -> Dark {
    Dark(child.into_any_element())
}

impl Element for Dark {
    type RequestLayoutState = ();
    type PrepaintState = ();

    fn id(&self) -> Option<ElementId> {
        None
    }
    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> {
        None
    }
    fn request_layout(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, window: &mut Window, cx: &mut App) -> (LayoutId, ()) {
        exchange(cx);
        let id = self.0.request_layout(window, cx);
        exchange(cx);
        (id, ())
    }
    fn prepaint(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, _: Bounds<Pixels>, _: &mut (), window: &mut Window, cx: &mut App) {
        exchange(cx);
        self.0.prepaint(window, cx);
        exchange(cx);
    }
    fn paint(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, _: Bounds<Pixels>, _: &mut (), _: &mut (), window: &mut Window, cx: &mut App) {
        exchange(cx);
        self.0.paint(window, cx);
        exchange(cx);
    }
}

/// Code in the web client's colours (`--code-*` in client/src/index.css), under the names the
/// highlighter has for its words.
fn syntax(c: &Colors) -> gpui_kit::component::highlighter::SyntaxColors {
    let of = |light: (f32, f32, f32), dark: (f32, f32, f32)| { let (l, ch, h) = if c.dark { dark } else { light }; oklch(l, ch, h) };
    let keyword = of((0.55, 0.15, 285.), (0.79, 0.09, 290.));
    let string = of((0.5, 0.13, 150.), (0.82, 0.09, 150.));
    let number = of((0.55, 0.13, 40.), (0.83, 0.1, 70.));
    let function = of((0.52, 0.13, 250.), (0.8, 0.08, 245.));
    let property = of((0.52, 0.1, 210.), (0.83, 0.07, 200.));
    let kind = of((0.55, 0.11, 320.), (0.81, 0.08, 340.));
    let comment = c.muted_fg.opacity(0.85);
    let quiet = c.foreground.opacity(0.6);
    let mut out = serde_json::Map::new();
    let mut put = |names: &[&str], color: Hsla, weight: Option<u16>, italic: bool| {
        for name in names {
            let mut style = serde_json::json!({ "color": Rgba::from(color) });
            if let Some(weight) = weight {
                style["font_weight"] = weight.into();
            }
            if italic {
                style["font_style"] = "italic".into();
            }
            out.insert((*name).into(), style);
        }
    };
    put(&["comment", "comment_doc"], comment, None, true);
    put(&["keyword", "boolean", "tag", "variable.special"], keyword, Some(500), false);
    put(&["string", "string.escape", "string.regex", "string.special"], string, None, false);
    put(&["number", "constant", "string.special.symbol"], number, None, false);
    put(&["function", "title", "constructor"], function, Some(500), false);
    put(&["property", "attribute", "label"], property, None, false);
    put(&["type", "enum", "variant"], kind, None, false);
    put(&["operator", "preproc", "punctuation", "punctuation.bracket", "punctuation.delimiter", "punctuation.list_marker", "punctuation.special"], quiet, None, false);
    put(&["emphasis"], c.foreground, None, true);
    put(&["emphasis.strong"], c.foreground, Some(600), false);
    put(&["link_text", "link_uri"], string, None, false);
    serde_json::from_value(serde_json::Value::Object(out)).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rgb(color: Hsla) -> [u8; 3] {
        let c: Rgba = color.into();
        [c.r, c.g, c.b].map(|v| (v * 255.).round() as u8)
    }

    #[test]
    fn arabic_wraps_in_reading_order() {
        let system = std::sync::Arc::new(gpui_kit::TextSystem::new(std::sync::Arc::new(gpui_renderer_wgpu::CosmicTextSystem::new_without_system_fonts(FONT))));
        let fonts = ["Figtree-Regular", "JetBrainsMono-Regular", "IBMPlexSansArabic-Regular"].map(|f| std::fs::read(format!("assets/fonts/{f}.ttf")).unwrap().into());
        system.add_fonts(fonts.to_vec()).unwrap();
        let window = gpui_kit::WindowTextSystem::new(system);
        let lay = |text: &str, width: f32| {
            let run = gpui_kit::TextRun { len: text.len(), font: face(), ..Default::default() };
            window.shape_text(text.to_string().into(), gpui_kit::px(14.), &[run], Some(gpui_kit::px(width)), None).unwrap().remove(0)
        };
        let text = "\u{627}\u{644}\u{645}\u{62d}\u{644}\u{644} \u{64a}\u{642}\u{631}\u{623} \u{627}\u{644}\u{646}\u{635} \u{62d}\u{631}\u{641}\u{627}\u{64b} \u{628}\u{639}\u{62f} \u{62d}\u{631}\u{641}.";
        let whole = lay(text, 1000.);
        let glyphs: Vec<(usize, f32)> = whole.runs().iter().flat_map(|r| r.glyphs.iter().map(|g| (g.index, f32::from(g.position.x)))).collect();
        // The stop ends the sentence, so it stands first from the left.
        assert_eq!(glyphs[0].0, text.len() - 1, "{glyphs:?}");
        assert!(glyphs.windows(2).all(|g| g[0].1 <= g[1].1), "{glyphs:?}");
        // A name in the other script first changes nothing about the way it is read.
        let named = lay(&format!("API {text}"), 1000.);
        let first = named.runs().iter().flat_map(|r| &r.glyphs).next().unwrap();
        assert_eq!((first.index, f32::from(first.position.x).round()), (text.len() + 3, 0.));
        assert!((f32::from(named.width() - whole.width()) - 28.).abs() < 6., "{:?} {:?}", named.width(), whole.width());
        // Figures are read from the left inside it, and come first.
        let timed = lay("12 \u{62b}\u{627}\u{646}\u{64a}\u{629}", 1000.);
        let glyphs: Vec<(usize, f32)> = timed.runs().iter().flat_map(|r| r.glyphs.iter().map(|g| (g.index, f32::from(g.position.x)))).collect();
        assert_eq!(glyphs.iter().rev().take(2).map(|g| g.0).collect::<Vec<_>>(), [1, 0], "{glyphs:?} {:?}", timed.width());
        assert!(glyphs.last().unwrap().1 < f32::from(timed.width()), "{glyphs:?} {:?}", timed.width());
        let cut = lay(text, 80.);
        let starts: Vec<usize> = cut.wrap_boundaries().iter().map(|b| cut.runs()[b.run_ix].glyphs[b.glyph_ix].index).collect();
        assert!(starts.len() >= 2 && starts.is_sorted(), "{starts:?}");
        assert!(starts.iter().all(|at| text[..*at].ends_with(' ')), "{starts:?}");
    }

    #[gpui_kit::test]
    fn the_dark_side_is_put_on_and_taken_off(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            let light = prefs::Prefs { theme: ThemeChoice::Light, ..Default::default() };
            crate::prefs::pretend(light, cx);
            apply(None, cx);
            let page = (colors(cx).foreground, Theme::global(cx).foreground);
            exchange(cx);
            assert!(colors(cx).dark && Theme::global(cx).is_dark());
            assert_eq!(Theme::global(cx).foreground, colors(cx).foreground);
            exchange(cx);
            assert!(!colors(cx).dark && !Theme::global(cx).is_dark());
            assert_eq!((colors(cx).foreground, Theme::global(cx).foreground), page);
        });
    }

    /// Against what Chrome paints for the same declarations.
    #[test]
    fn oklch_matches_the_browser() {
        assert_eq!(rgb(oklch(0.145, 0., 0.)), [10, 10, 10]);
        assert_eq!(rgb(oklch(0.577, 0.245, 27.325)), [231, 0, 11]);
        assert_eq!(rgb(oklch(0.97, 0., 0.)), [245, 245, 245]);
    }

    #[test]
    fn a_theme_is_read_in_every_spelling() {
        assert_eq!(rgb(css("#2f55d4").unwrap()), [47, 85, 212]);
        assert_eq!(rgb(css("#fff").unwrap()), [255, 255, 255]);
        assert_eq!(rgb(css("oklch(0.577 0.245 27.325)").unwrap()), [231, 0, 11]);
        assert!((css("rgba(0, 0, 0, 0.12)").unwrap().a - 0.12).abs() < 0.001);
        assert!((css("oklch(1 0 0 / 10%)").unwrap().a - 0.1).abs() < 0.001);
        assert!(css("tomato").is_none());
        for theme in BUILTIN.iter() {
            for half in ["light", "dark"] {
                for (token, value) in theme[half].as_object().unwrap() {
                    assert!(css(value.as_str().unwrap()).is_some(), "{} {half} {token}: {value}", theme["id"]);
                }
            }
        }
        assert!(BUILTIN.len() > 10);
    }

    #[test]
    fn code_is_in_the_web_clients_colours() {
        for c in [Colors::light(), Colors::dark()] {
            let words = syntax(&c);
            let of = |name: &str| words.style(name).and_then(|s| s.color).map(rgb);
            assert_eq!(of("string"), Some(rgb(if c.dark { oklch(0.82, 0.09, 150.) } else { oklch(0.5, 0.13, 150.) })));
            assert!(["keyword", "number", "function", "property", "type", "comment", "comment.doc", "punctuation"].iter().all(|n| of(n).is_some()));
        }
    }

    #[test]
    fn a_theme_chooses_in_its_own_accent_and_a_grey_one_in_ink() {
        let blue = Colors::light().wearing(&serde_json::json!({"primary": "#1a73e8", "foreground": "#111111"}));
        assert_eq!(blue.tint, blue.primary);
        let grey = Colors::light().wearing(&serde_json::json!({"primary": "#222222", "ring": "#888888", "foreground": "#111111"}));
        assert_eq!(grey.tint, grey.foreground);
    }

    #[test]
    fn a_palette_on_its_way_starts_and_ends_exactly() {
        let (a, b) = (Colors::light(), Colors::dark());
        assert!(a.between(&b, 1.) == b);
        assert_eq!(a.between(&b, 0.).background, a.background);
    }

    #[test]
    fn mix_is_even_handed() {
        let (a, b) = (gray(0.2), gray(0.8));
        assert_eq!(rgb(mix(a, 100., b)), rgb(a));
        assert_eq!(rgb(mix(a, 50., b)), rgb(gray(0.5)));
    }
}
