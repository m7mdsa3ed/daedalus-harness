//! Settings, Usage: what is left of each plan, then what the model calls added up to.
//!
//! Tokens here are all of them. The ledger's "input" is only what no cache held, which on a long
//! thread is under a hundredth of what a model read.

use crate::theme::px;
use crate::{
    config::Mark,
    i,
    openui::{palette, ticks},
    pages::{fetch, tabs, waiting},
    platform::now_ms,
    store::store,
    theme::{Colors, colors},
    ui::{self, Look, button, card, col, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::Value;

const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;
/// Groups with a colour of their own. The rest share one.
const TOLD_APART: usize = 5;
/// Rows of the breakdown before the rest are folded away.
const FIRST: usize = 6;

// ---- the calls ----

#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Sums {
    calls: i64,
    fresh: i64,
    cache_read: i64,
    cache_write: i64,
    output: i64,
    cost: f64,
    /// Calls that said what they cost.
    costed: i64,
}

impl Sums {
    fn of(v: &Value) -> Self {
        let n = |k: &str| v[k].as_i64().unwrap_or(0);
        Self { calls: n("calls"), fresh: n("input"), cache_read: n("cacheRead"), cache_write: n("cacheWrite"), output: n("output"), cost: v["costUsd"].as_f64().unwrap_or(0.), costed: n("costed") }
    }
    fn add(&mut self, o: &Self) {
        self.calls += o.calls;
        self.fresh += o.fresh;
        self.cache_read += o.cache_read;
        self.cache_write += o.cache_write;
        self.output += o.output;
        self.cost += o.cost;
        self.costed += o.costed;
    }
    fn prompt(&self) -> i64 {
        self.fresh + self.cache_read + self.cache_write
    }
    fn tokens(&self) -> i64 {
        self.prompt() + self.output
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Measure {
    Tokens,
    Output,
    Calls,
}

impl Measure {
    fn of(self, s: &Sums) -> i64 {
        match self {
            Measure::Tokens => s.tokens(),
            Measure::Output => s.output,
            Measure::Calls => s.calls,
        }
    }
    fn say(self, n: i64) -> String {
        if self == Measure::Calls { count(n) } else { ui::tokens(n) }
    }
    fn name(self) -> &'static str {
        match self {
            Measure::Tokens => "tokens",
            Measure::Output => "tokens written",
            Measure::Calls => "calls",
        }
    }
}

struct Group {
    key: String,
    name: String,
    sums: Sums,
    /// The same, for each slot of the range.
    slots: Vec<Sums>,
}

/// The slots a range is drawn in: when each starts, and how long one is. The server cuts at the
/// same places, since both count from the reader's midnight at the same offset.
fn slots(days: usize, now: i64, offset: i64) -> (Vec<i64>, i64) {
    let shift = offset * 60_000;
    let today = (now + shift).div_euclid(DAY) * DAY - shift;
    if days <= 1 {
        return ((0..24).map(|n| today + n * HOUR).collect(), HOUR);
    }
    ((0..days as i64).rev().map(|n| today - n * DAY).collect(), DAY)
}

/// What the server's rows say of each group, the one with the most tokens first.
fn groups(rows: &Value, starts: &[i64], size: i64) -> Vec<Group> {
    let mut out: Vec<Group> = Vec::new();
    for r in rows.as_array().into_iter().flatten() {
        let key = r["key"].as_str().unwrap_or_default();
        let sums = Sums::of(r);
        let at = match out.iter().position(|g| g.key == key) {
            Some(at) => at,
            None => {
                out.push(Group { key: key.into(), name: String::new(), sums: Sums::default(), slots: vec![Sums::default(); starts.len()] });
                out.len() - 1
            }
        };
        let group = &mut out[at];
        // Rows come oldest first, so the name that stays is the newest.
        if let Some(name) = r["name"].as_str().filter(|n| !n.is_empty()) {
            group.name = name.into();
        }
        group.sums.add(&sums);
        if let (Some(at), Some(first)) = (r["at"].as_i64(), starts.first())
            && at >= *first
            && let Some(slot) = group.slots.get_mut(((at - first) / size) as usize)
        {
            slot.add(&sums);
        }
    }
    out.sort_by_key(|g| std::cmp::Reverse(g.sums.tokens()));
    out
}

fn count(n: i64) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (at, d) in digits.chars().enumerate() {
        if at > 0 && (digits.len() - at).is_multiple_of(3) {
            out.push(',');
        }
        out.push(d);
    }
    out
}

fn share(part: i64, whole: i64) -> String {
    match part as f64 / whole.max(1) as f64 * 100. {
        0. => "0%".into(),
        p if p < 1. => "<1%".into(),
        p => format!("{p:.0}%"),
    }
}

// ---- the plans ----

#[derive(Clone, Debug, PartialEq)]
struct Limit {
    label: String,
    /// 0 to 1.
    used: f32,
    amount: Option<String>,
    resets_at: Option<i64>,
    resets_label: Option<String>,
    minutes: Option<i64>,
    unlimited: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
struct Account {
    title: String,
    detail: String,
    limits: Vec<Limit>,
    balance: Option<String>,
    /// Why there is nothing to measure.
    silent: Option<String>,
}

impl Account {
    fn peak(&self) -> f32 {
        self.limits.iter().filter(|l| !l.unlimited).map(|l| l.used).fold(0., f32::max)
    }
}

#[derive(Debug, Default, PartialEq)]
struct Plans {
    /// Something of it is used, the fullest first.
    spent: Vec<Account>,
    /// Untouched, or not telling.
    quiet: Vec<Account>,
    off: Vec<String>,
}

fn amount(w: &Value) -> Option<String> {
    let (used, cap) = (w["used"].as_f64()?, w["cap"].as_f64().filter(|c| *c > 0.)?);
    let n = |v: f64| if v.fract() == 0. { count(v as i64) } else { format!("{v:.2}") };
    Some(format!("{} of {}{}", n(used), n(cap), w["unit"].as_str().map(|u| format!(" {u}")).unwrap_or_default()))
}

/// A name some gateways only have as a key.
fn worded(label: &str) -> String {
    if !label.contains('_') || label.contains(' ') {
        return label.into();
    }
    let words = label.replace('_', " ");
    let mut letters = words.chars();
    letters.next().map(|f| f.to_uppercase().chain(letters).collect()).unwrap_or_default()
}

/// Limits that read exactly alike are one pool under several names, and are said once.
fn limits<'a>(windows: impl Iterator<Item = &'a Value>) -> Vec<Limit> {
    let mut out: Vec<Limit> = Vec::new();
    for w in windows {
        let limit = Limit {
            label: worded(w["label"].as_str().unwrap_or("Limit")),
            used: (w["usedPercent"].as_f64().unwrap_or(0.) / 100.).clamp(0., 1.) as f32,
            amount: amount(w),
            resets_at: w["resetsAt"].as_i64(),
            resets_label: w["resetsLabel"].as_str().map(str::to_string),
            minutes: w["windowMinutes"].as_i64(),
            unlimited: w["unlimited"] == true,
        };
        let same = |o: &&mut Limit| limit.used > 0. && limit.amount.is_some() && limit.resets_at.is_some() && Limit { label: o.label.clone(), ..limit.clone() } == **o;
        match out.iter_mut().find(same) {
            Some(twin) => twin.label = format!("{}, {}", twin.label, limit.label),
            None => out.push(limit),
        }
    }
    out.sort_by(|a, b| b.used.total_cmp(&a.used));
    out
}

fn plans(quotas: &Value, name_of: impl Fn(&Value) -> String) -> Plans {
    let mut out = Plans::default();
    let text = |v: &Value| v.as_str().map(str::trim).filter(|t| !t.is_empty()).map(str::to_string);
    let mut file = |a: Account| if a.peak() > 0. || a.balance.is_some() { out.spent.push(a) } else { out.quiet.push(a) };
    let mut off = Vec::new();
    for q in quotas.as_array().into_iter().flatten() {
        let name = name_of(q);
        let windows = || q["windows"].as_array().into_iter().flatten();
        let accounts: Vec<&Value> = q["accounts"].as_array().into_iter().flatten().collect();
        for a in &accounts {
            let who = text(&a["name"]).unwrap_or_default();
            let title = text(&a["providerLabel"]).or(text(&a["provider"])).unwrap_or_else(|| name.clone());
            if a["disabled"] == true {
                off.push(if who.is_empty() { title } else { format!("{title} ({who})") });
                continue;
            }
            let own = limits(windows().filter(|w| w["group"].is_string() && w["group"] == a["group"]));
            let plan = text(&a["plan"]).filter(|p| !p.eq_ignore_ascii_case(&title));
            let silent = own.is_empty().then(|| text(&a["state"]).unwrap_or("No limits reported".into()));
            file(Account { detail: [Some(who).filter(|w| !w.is_empty()), plan, Some(name.clone())].into_iter().flatten().collect::<Vec<_>>().join(" \u{b7} "), title, limits: own, balance: None, silent });
        }
        // Of a gateway's, only what none of its accounts answers for.
        let own = limits(windows().filter(|w| !accounts.iter().any(|a| w["group"].is_string() && a["group"] == w["group"])));
        let balance = q["credits"].is_object().then(|| if q["credits"]["unlimited"] == true { Some("Unlimited".into()) } else { text(&q["credits"]["balance"]) }).flatten();
        if !accounts.is_empty() && own.is_empty() && balance.is_none() {
            continue;
        }
        let silent = (own.is_empty() && balance.is_none()).then(|| match q["status"].as_str().unwrap_or_default() {
            "api-key" => "Runs on an API key, so it has no plan to use up.".into(),
            "unauthenticated" => "Not signed in to a plan on the server.".into(),
            "unsupported" => "Does not report what is used.".into(),
            "error" => text(&q["error"]).unwrap_or("Couldn't be read.".into()),
            _ => "No limits reported.".into(),
        });
        file(Account { title: name, detail: if accounts.is_empty() { text(&q["planName"]).unwrap_or_default() } else { String::new() }, limits: own, balance, silent });
    }
    out.off = off;
    out.spent.sort_by(|a, b| b.peak().total_cmp(&a.peak()));
    out
}

fn left(ms: i64) -> String {
    let minutes = (ms / 60_000).max(1);
    match minutes {
        0..60 => format!("{minutes}m"),
        60..1_440 => format!("{}h {}m", minutes / 60, minutes % 60),
        _ => format!("{}d {}h", minutes / 1_440, minutes % 1_440 / 60),
    }
}

/// How long until it is used up at the rate so far, when that is before it starts over. As the web
/// client's windowPace, nothing is said in the first tenth of a window: one early request is no rate.
fn runs_out(l: &Limit, now: i64) -> Option<i64> {
    let (whole, rest) = (l.minutes? * 60_000, l.resets_at? - now);
    let gone = whole - rest;
    if rest <= 0 || gone < whole / 10 || l.used <= 0. || l.used >= 1. {
        return None;
    }
    let to_go = ((1. - l.used) as f64 / l.used as f64 * gone as f64) as i64;
    (to_go < rest).then_some(to_go)
}

// ---- the page ----

const BY: [(&str, &str); 4] = [("Model", "model"), ("Project", "project"), ("Agent", "agent"), ("Profile", "profile")];

pub struct Usage {
    days: usize,
    by: usize,
    measure: Measure,
    /// The slot being looked at, by when it starts.
    at: Option<i64>,
    all: bool,
    reading: bool,
    /// The ledger reaches further back than the ranges that are always there.
    deep: bool,
    focus: FocusHandle,
}

impl Usage {
    pub fn new(cx: &mut Context<Self>) -> Self {
        let shared = store(cx);
        cx.observe(&shared, |_, _, cx| cx.notify()).detach();
        // These move with every turn, so what an earlier visit read is only good until this one's arrives.
        cx.defer(move |cx| shared.update(cx, |s, cx| s.invalidate(&["/api/usage/", "/api/quota"], cx)));
        Self { days: 30, by: 0, measure: Measure::Tokens, at: None, all: false, reading: false, deep: false, focus: cx.focus_handle() }
    }

    fn refresh(&mut self, cx: &mut Context<Self>) {
        self.reading = true;
        let call = store(cx).update(cx, |s, cx| s.call("GET", "/api/quota?refresh=1", None, cx));
        cx.spawn(async move |this, cx| {
            let read = call.await;
            let _ = this.update(cx, |this, cx| {
                this.reading = false;
                store(cx).update(cx, |s, cx| match read {
                    Ok(_) => s.invalidate(&["/api/quota"], cx),
                    Err(error) => s.failed("Couldn't read the plans", &error, cx),
                });
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn limits(&self, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        const PATH: &str = "/api/quota";
        let read = fetch(PATH, cx);
        let when = read.iter().filter_map(|v| v.as_array()).flatten().filter_map(|q| q["fetchedAt"].as_i64()).min();
        let hint = match when.map(ui::time::age).as_deref() {
            None => "What is used of each account.".to_string(),
            Some("now") => "What is used of each account. Read just now.".into(),
            Some(age) => format!("What is used of each account. Read {age} ago."),
        };
        let again = button("read-plans", "Refresh").look(Look::Outline).glyph(i!("refresh-cw")).busy(self.reading).on_click(cx.listener(|this, _, _, cx| this.refresh(cx)));
        let head = titled("Plans", hint, Some(again.into_any_element()), c);
        let Some(read) = read else { return col().gap(px(14.)).child(head).child(waiting(PATH, c, cx)).into_any_element() };
        let said = {
            let shared = store(cx);
            let s = shared.read(cx);
            plans(&read, |q| {
                let id = |k: &str| q[k].as_str().unwrap_or_default().to_string();
                if q["source"] == "profile" { s.profile(&id("profileId")).map_or_else(|| id("profileId"), |p| p.name.clone()) } else { s.agent(&id("agentId")).map_or_else(|| id("agentId"), |a| a.name.clone()) }
            })
        };
        let none = said.spent.is_empty() && said.quiet.is_empty() && said.off.is_empty();
        let odd = said.spent.len() % 2 == 1 && said.spent.len() > 1;
        let cards: Vec<AnyElement> = said.spent.iter().enumerate().map(|(n, a)| account(n, a, c, window, cx)).collect();
        let mut rest: Vec<AnyElement> = said.quiet.iter().map(|a| {
            let title = if a.detail.is_empty() { a.title.clone() } else { format!("{} \u{b7} {}", a.title, a.detail) };
            match &a.silent {
                Some(why) => ui::setting(title, why.clone(), c, ui::state("No reading", c.muted_fg)),
                None => ui::setting(title, a.limits.iter().map(|l| l.amount.clone().map_or_else(|| l.label.clone(), |x| format!("{}: {x}", l.label))).collect::<Vec<_>>().join(", "), c, ui::state("Unused", c.success)),
            }
        }).collect();
        if !said.off.is_empty() {
            rest.push(ui::setting(format!("{} turned off", ui::plural(said.off.len(), "account")), said.off.join(", "), c, ui::state("Off", c.muted_fg)));
        }
        col()
            .gap(px(14.))
            .child(head)
            .when(none, |d| d.child(ui::empty(i!("gauge"), "No plan to show", "A signed-in agent reports its own, and a profile does once it names a usage provider.", c)))
            .when(!cards.is_empty(), |d| {
                // The page's own width decides whether two fit, and an odd one keeps its half.
                d.child(div().flex().flex_wrap().w_full().gap(px(12.)).children(cards).when(odd, |d| d.child(div().flex_grow_1().flex_shrink_1().flex_basis(px(340.)))))
            })
            .when(!rest.is_empty(), |d| d.child(ui::rows(c, rest)))
            .into_any_element()
    }

    fn calls(&mut self, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let offset = chrono::Local::now().offset().local_minus_utc() as i64 / 60;
        let (starts, size) = slots(self.days, now_ms(), offset);
        let by = BY[self.by].1;
        let timed = store(cx).read(cx).has("usageTimeline");
        let path = if timed {
            format!("/api/usage/timeline?groupBy={by}&bucket={}&offset={offset}&from={}", if size == HOUR { "hour" } else { "day" }, starts[0])
        } else {
            format!("/api/usage/calls?groupBy={by}&from={}", starts[0])
        };
        let read = fetch(&path, cx);
        if let Some(since) = read.as_ref().and_then(|v| v["since"].as_i64()) {
            self.deep = since < now_ms() - 32 * DAY;
        }
        let mut ranges = vec![("Today", 1), ("7 days", 7), ("30 days", 30)];
        if self.deep {
            ranges.push(("90 days", 90));
        }
        let range = tabs("usage-range", self.days, &ranges, c, cx, |this, days, _| (this.days, this.at, this.all) = (days, None, false));
        let head = titled("Activity", "Every model call this server recorded.".into(), Some(range.into_any_element()), c);
        let body = match read {
            None => card(c).min_h(px(420.)).justify_center().child(waiting(&path, c, cx)).into_any_element(),
            Some(v) => {
                let all = groups(&v[if timed { "rows" } else { "groups" }], &starts, size);
                if all.iter().all(|g| g.sums.calls == 0) {
                    card(c).child(ui::empty(i!("activity"), "No calls in this time", if self.days == 1 { "Nothing has asked a model yet today." } else { "Usage shows up after the first turn." }, c)).into_any_element()
                } else {
                    col()
                        .gap(px(12.))
                        .child(self.overview(&all, &starts, size, timed, c, window, cx))
                        .child(self.breakdown(&all, c, window, cx))
                        .into_any_element()
                }
            }
        };
        col().gap(px(14.)).child(head).child(body).into_any_element()
    }

    /// One figure, the bars it is the sum of, and what kind of tokens they were.
    #[allow(clippy::too_many_arguments)]
    fn overview(&self, all: &[Group], starts: &[i64], size: i64, timed: bool, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let slim = ui::narrow();
        let at = self.at.and_then(|at| starts.iter().position(|s| *s == at)).filter(|_| timed);
        let mut sums = Sums::default();
        all.iter().for_each(|g| sums.add(at.map_or(&g.sums, |n| &g.slots[n])));
        let span = match (at, self.days) {
            (Some(n), _) => slot_name(starts[n], size),
            (None, 1) => "today".into(),
            (None, days) => format!("in {days} days"),
        };
        let measure = tabs("usage-measure", self.measure, &[("Tokens", Measure::Tokens), ("Written", Measure::Output), ("Calls", Measure::Calls)], c, cx, |this, m, _| this.measure = m);
        let kinds = [
            ("Read from cache", sums.cache_read, 0.16),
            ("Added to cache", sums.cache_write, 0.34),
            ("New input", sums.fresh, 0.6),
            ("Written", sums.output, 1.),
        ];
        let whole = sums.tokens();
        let cost = (sums.cost > 0.).then(|| if sums.costed > 0 { format!("${:.2} reported, by {} of {} calls. The others did not say what they cost.", sums.cost, count(sums.costed), count(sums.calls)) } else { format!("${:.2} reported. Only some agents say what a call costs.", sums.cost) });
        card(c)
            .p(px(if slim { 14. } else { 20. }))
            .gap(px(18.))
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_start()
                    .gap(px(12.))
                    .child(
                        col()
                            .flex_grow_1()
                            .child(div().text_size(px(30.)).line_height(px(36.)).font_weight(FontWeight::SEMIBOLD).child(self.measure.say(self.measure.of(&sums))))
                            .child(div().text_size(px(13.)).line_height(px(19.)).text_color(c.muted_fg).child(format!("{} {span}", self.measure.name()))),
                    )
                    .child(measure),
            )
            .when(timed, |d| d.child(self.bars(all, starts, size, at, c, window, cx)))
            .child(
                col()
                    .gap(px(12.))
                    .pt(px(16.))
                    .border_t_1()
                    .border_color(c.rim)
                    .child(row().w_full().h(px(8.)).gap(px(2.)).children(kinds.iter().filter(|k| k.1 > 0).map(|(_, n, ink)| div().h_full().flex_basis(px(0.)).flex_grow(*n as f32 / whole.max(1) as f32).min_w(px(4.)).rounded(px(3.)).bg(c.foreground.opacity(*ink)))))
                    .child(div().grid().grid_cols(if slim { 2 } else { 4 }).gap(px(12.)).children(kinds.iter().map(|(name, n, ink)| {
                        col()
                            .min_w_0()
                            .gap(px(2.))
                            .child(row().gap(px(6.)).text_size(px(12.5)).text_color(c.muted_fg).child(div().flex_shrink_0().size(px(8.)).rounded(px(2.5)).bg(c.foreground.opacity(*ink))).child(div().truncate().child(*name)))
                            .child(row().items_baseline().gap(px(6.)).child(div().text_size(px(15.)).font_weight(FontWeight::MEDIUM).child(ui::tokens(*n))).child(div().text_size(px(12.5)).text_color(c.muted_fg).child(share(*n, whole))))
                    })))
                    .children(cost.map(|t| div().text_size(px(12.5)).line_height(px(18.)).text_color(c.muted_fg).child(t))),
            )
            .into_any_element()
    }

    #[allow(clippy::too_many_arguments)]
    fn bars(&self, all: &[Group], starts: &[i64], size: i64, at: Option<usize>, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let (slim, measure) = (ui::narrow(), self.measure);
        let tall = if slim { 150. } else { 190. };
        // The most of anything stands at the foot of every bar, so the same colour starts on the same line.
        let stacks: Vec<Vec<(i64, Hsla)>> = (0..starts.len())
            .map(|n| {
                let mut parts: Vec<(i64, Hsla)> = all.iter().take(TOLD_APART).enumerate().map(|(g, group)| (measure.of(&group.slots[n]), palette(g, c))).collect();
                parts.push((all.iter().skip(TOLD_APART).map(|g| measure.of(&g.slots[n])).sum(), others(c)));
                parts.into_iter().filter(|p| p.0 > 0).rev().collect()
            })
            .collect();
        let sums: Vec<i64> = stacks.iter().map(|s| s.iter().map(|p| p.0).sum()).collect();
        let marks = ticks(0., sums.iter().copied().max().unwrap_or(0).max(4) as f64);
        let top = marks[marks.len() - 1];
        let rise = crate::motion::arrive(SharedString::from(format!("usage-rise-{}-{}-{measure:?}", self.days, self.by)), 0., 1., crate::motion::OPEN, window, cx).max(0.);
        let every = (starts.len() as f32 / if slim { 4. } else { 8. }).ceil() as usize;
        let (count, last) = (starts.len(), starts.len() - 1);
        let gap = if count > 60 { 1. } else if slim { 2. } else { 4. };
        let ring = ui::ring(c);
        let keys: Vec<i64> = starts.to_vec();
        let said = at.map_or_else(|| format!("{} over time. Left and right go through it.", measure.name()), |n| format!("{}: {} {}", slot_name(starts[n], size), measure.say(sums[n]), measure.name()));
        let plot = div()
            .id("usage-plot")
            .role(Role::Group)
            .aria_label(said)
            .track_focus(&self.focus.clone().tab_stop(true))
            .focus_visible(move |s| s.shadow(ring))
            .relative()
            .flex_1()
            .min_w_0()
            .h_full()
            .rounded(px(6.))
            .on_hover(cx.listener(|this, on: &bool, _, cx| if !*on {
                this.at = None;
                cx.notify();
            }))
            .on_key_down(cx.listener(move |this, e: &KeyDownEvent, _, cx| {
                let here = this.at.and_then(|at| keys.iter().position(|k| *k == at));
                let to = match e.keystroke.key.as_str() {
                    "left" => Some(here.map_or(last, |n| n.saturating_sub(1))),
                    "right" => Some(here.map_or(0, |n| (n + 1).min(last))),
                    "home" => Some(0),
                    "end" => Some(last),
                    "escape" if here.is_some() => None,
                    _ => return,
                };
                cx.stop_propagation();
                this.at = to.map(|n| keys[n]);
                cx.notify();
            }))
            .children(marks.iter().map(|m| div().absolute().left_0().right_0().top(relative(1. - (m / top) as f32)).h(px(1.)).bg(c.rim)))
            .child(row().absolute().inset_0().items_end().children(stacks.into_iter().zip(&sums).enumerate().map(|(n, (parts, sum))| {
                let start = starts[n];
                let high = (*sum as f64 / top) as f32 * rise;
                div()
                    .id(("usage-slot", n))
                    .flex()
                    .flex_col()
                    .justify_end()
                    .flex_1()
                    .flex_basis(px(0.))
                    .min_w_0()
                    .h_full()
                    .px(px(gap / 2.))
                    .when(at.is_some_and(|a| a != n), |d| d.opacity(0.4))
                    .on_hover(cx.listener(move |this, on: &bool, _, cx| if *on {
                        this.at = Some(start);
                        cx.notify();
                    }))
                    // A finger has no pointer to rest on a bar.
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.at = Some(start);
                        cx.notify();
                    }))
                    .when(*sum > 0, |d| {
                        d.child(col().w_full().h(relative(high)).min_h(px(2.)).rounded_t(px(if count > 60 { 1. } else { 4. })).overflow_hidden().children(parts.into_iter().map(|(part, tone)| div().w_full().flex_basis(px(0.)).flex_grow(part as f32 / *sum as f32).bg(tone))))
                    })
            })));
        const AXIS: f32 = 44.;
        col()
            .w_full()
            .gap(px(6.))
            .pt(px(6.))
            .child(
                div()
                    .flex()
                    .w_full()
                    .h(px(tall))
                    .child(div().relative().flex_shrink_0().w(px(AXIS)).h_full().text_size(px(11.)).text_color(c.muted_fg).children(marks.iter().map(|m| div().absolute().left_0().top(px((1. - (m / top) as f32) * tall - 8.)).line_height(px(16.)).child(measure.say(*m as i64)))))
                    .child(plot),
            )
            .child(row().w_full().pl(px(AXIS)).text_size(px(11.)).text_color(c.muted_fg).children(starts.chunks(every).map(|run| {
                // A name begins under its bar and may use the room of those that have none.
                div().flex_basis(px(0.)).flex_grow(run.len() as f32).min_w_0().truncate().child(if size == HOUR { hour_name(run[0]) } else { ui::time::day(run[0]) })
            })))
            .into_any_element()
    }

    fn breakdown(&self, all: &[Group], c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let measure = self.measure;
        let whole: i64 = all.iter().map(|g| measure.of(&g.sums)).sum();
        // A colour belongs to its group whatever the list is sorted by.
        let mut order: Vec<(usize, &Group)> = all.iter().enumerate().collect();
        order.sort_by_key(|(_, g)| std::cmp::Reverse(measure.of(&g.sums)));
        let hidden = order.len().saturating_sub(FIRST);
        let shown = if self.all || hidden == 1 { order.len() } else { FIRST };
        let mut lines: Vec<AnyElement> = order
            .into_iter()
            .take(shown)
            .map(|(n, g)| {
                let tone = if n < TOLD_APART { palette(n, c) } else { others(c) };
                let value = measure.of(&g.sums);
                let mut facts = Vec::new();
                if measure != Measure::Tokens {
                    facts.push(format!("{} tokens", ui::tokens(g.sums.tokens())));
                }
                if measure != Measure::Calls {
                    facts.push(format!("{} {}", count(g.sums.calls), if g.sums.calls == 1 { "call" } else { "calls" }));
                }
                if measure != Measure::Output {
                    facts.push(format!("{} written", ui::tokens(g.sums.output)));
                }
                if g.sums.prompt() > 0 {
                    facts.push(format!("{} of input from cache", share(g.sums.cache_read, g.sums.prompt())));
                }
                row()
                    .items_start()
                    .w_full()
                    .px(px(if ui::narrow() { 14. } else { 20. }))
                    .py(px(12.))
                    .gap(px(12.))
                    .child(row().h(px(20.)).flex_shrink_0().gap(px(10.)).child(div().size(px(8.)).rounded(px(2.5)).bg(tone)).children(self.face(g, cx)))
                    .child(
                        col()
                            .flex_1()
                            .min_w_0()
                            .gap(px(7.))
                            .child(
                                row()
                                    .gap(px(12.))
                                    .text_size(px(14.))
                                    .line_height(px(20.))
                                    .child(div().flex_1().min_w_0().truncate().font_weight(FontWeight::MEDIUM).child(self.name(g, cx)))
                                    .child(div().flex_shrink_0().font_weight(FontWeight::MEDIUM).child(measure.say(value)))
                                    .child(div().flex_shrink_0().w(px(36.)).text_right().text_color(c.muted_fg).child(share(value, whole))),
                            )
                            .child(ui::meter(SharedString::from(format!("usage-{}-{}", self.by, g.key)), value as f32 / whole.max(1) as f32, tone, c, window, cx))
                            .child(div().text_size(px(12.5)).line_height(px(18.)).text_color(c.muted_fg).child(facts.join(" \u{b7} "))),
                    )
                    .into_any_element()
            })
            .collect();
        if hidden > 1 {
            let words = if self.all { "Show fewer".to_string() } else { format!("Show {hidden} more") };
            lines.push(row().justify_center().py(px(6.)).child(button("usage-all", words).look(Look::Ghost).on_click(cx.listener(|this, _, _, cx| {
                this.all = !this.all;
                cx.notify();
            }))).into_any_element());
        }
        let choices: Vec<(&'static str, usize)> = BY.iter().enumerate().map(|(n, b)| (b.0, n)).collect();
        let by = tabs("usage-by", self.by, &choices, c, cx, |this, by, _| (this.by, this.all) = (by, false));
        col()
            .gap(px(12.))
            .child(div().flex().flex_wrap().items_center().gap(px(10.)).pt(px(12.)).px(px(4.)).child(div().flex_grow_1().text_size(px(14.)).font_weight(FontWeight::MEDIUM).child("Where it went")).child(by))
            .child(ui::rows(c, lines))
            .into_any_element()
    }

    fn name(&self, g: &Group, cx: &App) -> String {
        let known = if BY[self.by].1 == "agent" { store(cx).read(cx).agent(&g.key).map(|a| a.name.clone()) } else { None };
        known.or_else(|| Some(g.name.clone()).filter(|n| !n.is_empty())).or_else(|| Some(g.key.clone()).filter(|k| !k.is_empty())).unwrap_or_else(|| "Not named".into())
    }

    fn face(&self, g: &Group, cx: &App) -> Option<AnyElement> {
        match BY[self.by].1 {
            "project" => Some(ui::project_face(&g.key, 18., cx)),
            "agent" => Some(Mark::Agent(g.key.clone()).draw(18., cx)),
            "profile" => Some(Mark::Profile(g.key.clone(), String::new()).draw(18., cx)),
            _ => None,
        }
    }
}

fn others(c: &Colors) -> Hsla {
    c.muted_fg.opacity(0.45)
}

fn hour_name(at: i64) -> String {
    use chrono::TimeZone as _;
    chrono::Local.timestamp_millis_opt(at).single().map(|t| t.format("%-I %p").to_string()).unwrap_or_default()
}

fn slot_name(at: i64, size: i64) -> String {
    if size == HOUR { format!("at {}", hour_name(at)) } else { format!("on {}", ui::time::day(at)) }
}

/// A part of this page. Its words stand over it and not beside it: a chart needs the width.
fn titled(title: &'static str, hint: String, action: Option<AnyElement>, c: &Colors) -> Div {
    div()
        .flex()
        .flex_wrap()
        .items_center()
        .w_full()
        .gap(px(12.))
        .px(px(4.))
        .child(col().flex_grow_1().flex_shrink_1().flex_basis(px(240.)).min_w_0().gap(px(2.)).child(div().text_size(px(16.)).line_height(px(22.)).font_weight(FontWeight::SEMIBOLD).child(title)).child(div().text_size(px(13.)).line_height(px(19.)).text_color(c.muted_fg).child(hint)))
        .children(action)
}

fn account(n: usize, a: &Account, c: &Colors, window: &mut Window, cx: &mut App) -> AnyElement {
    let (peak, now) = (a.peak(), now_ms());
    let word = match peak {
        p if p >= 1. => Some(("Used up", c.destructive)),
        p if p >= 0.9 => Some(("Nearly used up", c.destructive)),
        p if p >= 0.75 => Some(("Getting full", c.warning)),
        _ => None,
    };
    card(c)
        .flex_grow_1()
        .flex_shrink_1()
        .flex_basis(px(340.))
        .min_w_0()
        .p(px(16.))
        .gap(px(16.))
        .child(
            row()
                .items_start()
                .gap(px(12.))
                .child(col().flex_1().min_w_0().gap(px(1.)).child(div().truncate().text_size(px(14.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(a.title.clone())).when(!a.detail.is_empty(), |d| d.child(div().truncate().text_size(px(12.5)).line_height(px(18.)).text_color(c.muted_fg).child(a.detail.clone()))))
                .children(word.map(|(text, tone)| ui::state(text, tone))),
        )
        .children(a.balance.clone().map(|b| row().gap(px(12.)).text_size(px(13.)).child(div().flex_1().text_color(c.muted_fg).child("Balance")).child(div().font_weight(FontWeight::MEDIUM).child(b))))
        .children(a.limits.iter().enumerate().map(|(k, l)| {
            let tone = if l.used >= 0.9 { c.destructive } else if l.used >= 0.75 { c.warning } else { c.tint };
            let resets = l.resets_at.filter(|at| *at > now).map(|at| format!("Starts over in {}", left(at - now))).or(l.resets_label.clone());
            let early = runs_out(l, now).map(|ms| format!("Runs out in {}", left(ms)));
            let foot = l.amount.is_some() || resets.is_some() || early.is_some();
            col()
                .gap(px(6.))
                .child(
                    row()
                        .gap(px(12.))
                        .text_size(px(13.))
                        .line_height(px(18.))
                        .child(div().flex_1().min_w_0().truncate().child(l.label.clone()))
                        .child(div().flex_shrink_0().font_weight(FontWeight::MEDIUM).when(l.used >= 0.75 && !l.unlimited, |d| d.text_color(tone)).child(if l.unlimited { "No limit".to_string() } else { format!("{:.0}%", l.used * 100.) })),
                )
                .when(!l.unlimited, |d| d.child(ui::meter(SharedString::from(format!("plan-{n}-{k}")), l.used, if l.used > 0. { tone } else { c.lift }, c, window, cx)))
                .when(foot, |d| {
                    d.child(
                        row()
                            .gap(px(12.))
                            .text_size(px(12.))
                            .line_height(px(17.))
                            .text_color(c.muted_fg)
                            .child(div().flex_1().min_w_0().truncate().child(l.amount.clone().unwrap_or_default()))
                            .child(div().flex_shrink_0().when(early.is_some(), |d| d.text_color(c.destructive)).child(early.or(resets).unwrap_or_default())),
                    )
                })
        }))
        .into_any_element()
}

impl Render for Usage {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let plans = self.limits(&c, window, cx);
        let calls = store(cx).read(cx).has("modelCalls").then(|| self.calls(&c, window, cx));
        col().gap(px(40.)).child(plans).children(calls)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use serde_json::json;

    #[test]
    fn slots_start_at_the_readers_midnight() {
        // 2026-12-01T22:30Z is half past midnight on the 2nd, two hours east.
        let now = 1_796_164_200_000;
        let (days, size) = slots(7, now, 120);
        assert_eq!((days.len(), size, days[6]), (7, DAY, now - 30 * 60_000));
        let (hours, size) = slots(1, now, 120);
        assert_eq!((hours.len(), size, hours[0]), (24, HOUR, days[6]));
    }

    #[test]
    fn cached_tokens_decide_who_is_first() {
        let rows = json!([
            {"at": 0, "key": "a", "name": "A", "calls": 1, "input": 900, "cacheRead": 0, "cacheWrite": 0, "output": 10, "costUsd": null, "costed": 0},
            {"at": DAY, "key": "b", "name": "old", "calls": 2, "input": 1, "cacheRead": 5000, "cacheWrite": 7, "output": 3, "costUsd": 0.5, "costed": 1},
            {"at": DAY * 2, "key": "b", "name": "B", "calls": 1, "input": 1, "cacheRead": 0, "cacheWrite": 0, "output": 0, "costUsd": null, "costed": 0},
        ]);
        let g = groups(&rows, &[0, DAY, DAY * 2], DAY);
        assert_eq!(g.iter().map(|g| g.name.as_str()).collect::<Vec<_>>(), ["B", "A"]);
        assert_eq!((g[0].sums.tokens(), g[0].sums.calls, g[0].sums.costed), (5012, 3, 1));
        assert_eq!(g[0].slots.iter().map(Sums::tokens).collect::<Vec<_>>(), [0, 5011, 1]);
    }

    #[test]
    fn totals_without_a_time_are_still_groups() {
        let g = groups(&json!([{"key": "a", "name": "A", "calls": 4, "input": 2, "output": 1}]), &[DAY], DAY);
        assert_eq!((g[0].sums.calls, g[0].slots[0].calls), (4, 0));
    }

    #[test]
    fn a_gateway_is_its_accounts() {
        let w = |group: &str, label: &str, used: f64| json!({"group": group, "label": label, "used": used * 10., "cap": 1000, "usedPercent": used, "resetsAt": 5});
        let said = plans(
            &json!([
                {"source": "profile", "status": "subscription", "windows": [w("g1", "free_requests", 0.), w("g2", "Flash", 99.), w("g2", "Weekly", 99.), w("g2", "Day", 12.)], "accounts": [
                    {"name": "x", "group": "g1", "providerLabel": "OpenRouter", "plan": "OpenRouter"},
                    {"name": "y", "group": "g2", "providerLabel": "Antigravity"},
                    {"name": "z", "group": "g3", "providerLabel": "Claude", "state": "Needs admin"},
                    {"name": "off", "group": "g4", "providerLabel": "Codex", "disabled": true},
                ]},
                {"source": "agent", "status": "error", "error": "No limits came back", "windows": []},
            ]),
            |_| "gate".into(),
        );
        assert_eq!(said.spent.len(), 1);
        assert_eq!(said.spent[0].limits.iter().map(|l| l.label.as_str()).collect::<Vec<_>>(), ["Flash, Weekly", "Day"]);
        assert_eq!(said.quiet.iter().map(|a| (a.title.as_str(), a.detail.as_str(), a.silent.as_deref())).collect::<Vec<_>>(), [("OpenRouter", "x \u{b7} gate", None), ("Claude", "z \u{b7} gate", Some("Needs admin")), ("gate", "", Some("No limits came back"))]);
        assert_eq!(said.quiet[0].limits[0].label, "Free requests");
        assert_eq!(said.off, ["Codex (off)"]);
    }

    #[test]
    fn a_fast_spend_says_when_it_ends() {
        let limit = |used: f32, resets_at: i64| Limit { label: String::new(), used, amount: None, resets_at: Some(resets_at), resets_label: None, minutes: Some(100), unlimited: false };
        // Half the window gone and 80% used: the last fifth lasts an eighth of the window.
        assert_eq!(runs_out(&limit(0.8, 50 * 60_000), 0).map(|ms| (ms + 500) / 1_000), Some(750));
        assert_eq!(runs_out(&limit(0.3, 50 * 60_000), 0), None);
        assert_eq!(runs_out(&limit(0.8, 95 * 60_000), 0), None);
    }

    #[test]
    fn figures_are_said_plainly() {
        assert_eq!([count(7), count(1_000), count(25_043)], ["7", "1,000", "25,043"]);
        assert_eq!([share(0, 9), share(1, 1_000), share(1, 2)], ["0%", "<1%", "50%"]);
        assert_eq!([left(5 * 60_000), left(80 * 60_000), left(4 * DAY + HOUR)], ["5m", "1h 20m", "4d 1h"]);
    }
}
