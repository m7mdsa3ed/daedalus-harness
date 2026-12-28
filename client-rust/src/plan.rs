//! What is left of a plan: the one reader of it, and how it is drawn on Usage, over the message box and in
//! Details. A reading always says who runs the plan, which plan it is, whose login it is on and what each
//! limit covers. A gateway is many plans behind one address, and a thread spends the one its model runs on.

use crate::{
    config::Mark,
    pages::fetch,
    platform::now_ms,
    route::Route,
    store::store,
    theme::{Colors, colors, px},
    tools::capital,
    ui::{self, col, row},
    usage::count,
    wire::{Model, Session},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::Value;

const HOUR: i64 = 3_600_000;

#[derive(Clone, Debug, PartialEq)]
pub struct Limit {
    pub name: String,
    /// 0 to 1.
    pub used: f32,
    pub amount: Option<String>,
    resets_at: Option<i64>,
    resets_label: Option<String>,
    minutes: Option<i64>,
    pub unlimited: bool,
}

/// One login at one provider.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Account {
    pub key: String,
    pub provider: String,
    logo: String,
    pub plan: Option<String>,
    /// Whose it is, when that says more than the provider does.
    pub who: String,
    /// What the ids of the models that spend it start with.
    serves: Vec<String>,
    /// The profile's models that spend it, when the server says which do.
    pub models: Option<Vec<String>>,
    pub limits: Vec<Limit>,
    pub balance: Option<String>,
    /// Why there is nothing to measure.
    pub silent: Option<String>,
    pub off: bool,
}

impl Account {
    /// The limit that runs out first.
    pub fn fullest(&self) -> Option<&Limit> {
        self.limits.iter().filter(|l| !l.unlimited).max_by(|a, b| a.used.total_cmp(&b.used))
    }
    pub fn peak(&self) -> f32 {
        self.fullest().map_or(0., |l| l.used)
    }
    /// Its plan and its login, on one line.
    pub fn detail(&self) -> String {
        [self.plan.as_ref().map(|p| plan_name(p)), Some(self.who.clone()).filter(|w| !w.is_empty())].into_iter().flatten().collect::<Vec<_>>().join(" \u{b7} ")
    }
    /// How it stands, in as few words as there are.
    pub fn says(&self) -> String {
        match (&self.balance, self.fullest()) {
            (_, Some(l)) => used(l),
            (Some(balance), None) => balance.clone(),
            (None, None) if self.limits.is_empty() => "No reading".into(),
            (None, None) => "No limit".into(),
        }
    }
    fn spent_by(&self, model: &str) -> bool {
        model.split_once('/').is_some_and(|(to, _)| self.serves.iter().any(|s| s.eq_ignore_ascii_case(to)))
    }
}

/// What one profile, or one agent's own login, reported.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Plan {
    pub name: String,
    profile: String,
    agent: String,
    pub gateway: bool,
    /// In the order the gateway spends them.
    pub accounts: Vec<Account>,
}

fn text(v: &Value) -> Option<String> {
    v.as_str().map(str::trim).filter(|t| !t.is_empty()).map(str::to_string)
}

fn amount(w: &Value) -> Option<String> {
    let n = |v: f64| if v.fract() == 0. { count(v as i64) } else { format!("{v:.2}") };
    let unit = w["unit"].as_str().map(|u| format!(" {u}")).unwrap_or_default();
    let used = w["used"].as_f64()?;
    match w["cap"].as_f64().filter(|c| *c > 0.) {
        Some(cap) => Some(format!("{} of {}{unit}", n(used), n(cap))),
        None => (w["unlimited"] == true && used > 0.).then(|| format!("{}{unit} used", n(used))),
    }
}

/// How long a limit runs, from a word for it.
fn period(word: &str) -> Option<(&'static str, i64)> {
    match word.trim().to_lowercase().as_str() {
        "5h" | "5 hour" | "5 hours" | "5-hour" | "session" => Some(("5-hour", 5)),
        "1h" | "hourly" => Some(("Hourly", 1)),
        "1d" | "24h" | "day" | "daily" => Some(("Daily", 24)),
        "7d" | "week" | "weekly" => Some(("Weekly", 7 * 24)),
        "30d" | "month" | "monthly" => Some(("Monthly", 30 * 24)),
        _ => None,
    }
}

/// What a limit is called, and how many minutes it runs. Every provider has its own way to write the same
/// one ("5h", "Session (5h)", "weekly fable (7d)"), and some only have a key for it. A length that the time
/// it starts over at contradicts is left out: a wrong one is worse than none.
fn limit_name(label: &str, resets_in: Option<i64>) -> (String, Option<i64>) {
    let label = if label.contains('_') && !label.contains(' ') { label.replace('_', " ") } else { label.to_string() };
    let (head, tail) = label.strip_suffix(')').and_then(|l| l.rsplit_once(" (")).unwrap_or((label.as_str(), ""));
    let mut found = period(tail);
    let covers = if found.is_none() { tail } else { "" };
    let mut rest = Vec::new();
    for word in head.split_whitespace() {
        match period(word) {
            Some(p) => found = found.or(Some(p)),
            None => rest.push(word),
        }
    }
    let Some((every, hours)) = found else { return (capital(&label), None) };
    rest.retain(|w| !matches!(w.to_lowercase().as_str(), "current" | "window" | "limit"));
    let what = match (rest.join(" "), covers) {
        (what, "") => what,
        (what, covers) if what.is_empty() => covers.to_string(),
        (what, covers) => format!("{what} ({covers})"),
    };
    if resets_in.is_some_and(|ms| ms > (hours + 1) * HOUR) {
        return (if what.is_empty() { "Usage limit".into() } else { capital(&what) }, None);
    }
    (if what.is_empty() { format!("{every} limit") } else { format!("{}, {}", capital(&what), every.to_lowercase()) }, Some(hours * 60))
}

/// Limits that read exactly alike are one pool under several names, and are said once.
fn limits<'a>(windows: impl Iterator<Item = &'a Value>, now: i64) -> Vec<Limit> {
    let mut out: Vec<Limit> = Vec::new();
    for w in windows {
        let resets_at = w["resetsAt"].as_i64();
        let (name, minutes) = limit_name(w["label"].as_str().unwrap_or("Limit"), resets_at.map(|at| at - now));
        let limit = Limit {
            name,
            used: (w["usedPercent"].as_f64().unwrap_or(0.) / 100.).clamp(0., 1.) as f32,
            amount: amount(w),
            resets_at,
            resets_label: text(&w["resetsLabel"]),
            minutes: w["windowMinutes"].as_i64().or(minutes),
            unlimited: w["unlimited"] == true,
        };
        let same = |o: &&mut Limit| limit.used > 0. && limit.amount.is_some() && limit.resets_at.is_some() && Limit { name: o.name.clone(), minutes: o.minutes, ..limit.clone() } == **o;
        match out.iter_mut().find(same) {
            Some(twin) => twin.name = format!("{} and {}", twin.name, limit.name),
            None => out.push(limit),
        }
    }
    out.sort_by(|a, b| b.used.total_cmp(&a.used));
    out
}

/// A login without what only repeats who runs it: "Claude (work)" at Claude is "work".
fn login(name: &str, provider: &str) -> String {
    let rest = name.get(..provider.len()).filter(|head| !provider.is_empty() && head.eq_ignore_ascii_case(provider)).map_or(name, |_| name[provider.len()..].trim());
    let inside = rest.strip_prefix('(').and_then(|r| r.strip_suffix(')'));
    // Only a pair around all of it goes, so "(a) b (c)" keeps both of its own.
    let whole = inside.filter(|r| {
        let mut deep = 0;
        r.chars().all(|c| {
            deep += match c { '(' => 1, ')' => -1, _ => 0 };
            deep >= 0
        })
    });
    whole.unwrap_or(if rest.starts_with('(') || rest.is_empty() || rest.len() == name.len() { rest } else { name }).trim().to_string()
}

fn plan_name(plan: &str) -> String {
    if plan.to_lowercase().ends_with("plan") { capital(plan) } else { format!("{} plan", capital(plan)) }
}

impl Plan {
    fn read(q: &Value, name: String, models: &[Model], now: i64) -> Self {
        let windows = || q["windows"].as_array().into_iter().flatten();
        let listed: Vec<&Value> = q["accounts"].as_array().into_iter().flatten().collect();
        let id = |k: &str| q[k].as_str().unwrap_or_default().to_string();
        let mut accounts: Vec<Account> = listed
            .iter()
            .enumerate()
            .map(|(n, a)| {
                let provider = text(&a["providerLabel"]).or(text(&a["provider"])).unwrap_or_else(|| name.clone());
                let mut account = Account {
                    key: text(&a["id"]).unwrap_or_else(|| n.to_string()),
                    logo: text(&a["logoUrl"]).unwrap_or_default(),
                    plan: text(&a["plan"]).filter(|p| !p.eq_ignore_ascii_case(&provider)),
                    who: login(&text(&a["name"]).unwrap_or_default(), &provider),
                    serves: a["serves"].as_array().into_iter().flatten().filter_map(text).collect(),
                    limits: limits(windows().filter(|w| w["group"].is_string() && w["group"] == a["group"]), now),
                    off: a["disabled"] == true,
                    provider,
                    ..Default::default()
                };
                account.silent = account.limits.is_empty().then(|| text(&a["state"]).unwrap_or("No limits reported".into()));
                account.models = (!account.serves.is_empty()).then(|| models.iter().filter(|m| !m.hidden && account.spent_by(&m.id)).map(|m| if m.label.is_empty() { m.id.clone() } else { m.label.clone() }).collect());
                account
            })
            .collect();
        // Of a gateway's, only what none of its accounts answers for.
        let own = limits(windows().filter(|w| !listed.iter().any(|a| w["group"].is_string() && a["group"] == w["group"])), now);
        let balance = q["credits"].is_object().then(|| if q["credits"]["unlimited"] == true { Some("Unlimited".into()) } else { text(&q["credits"]["balance"]) }).flatten();
        let gateway = !listed.is_empty();
        if !gateway || !own.is_empty() || balance.is_some() {
            let silent = (own.is_empty() && balance.is_none()).then(|| match q["status"].as_str().unwrap_or_default() {
                "api-key" => "Runs on an API key, so it has no plan to use up.".into(),
                "unauthenticated" => "Not signed in to a plan on the server.".into(),
                "unsupported" => "Does not report what is used.".into(),
                "error" => text(&q["error"]).unwrap_or("Couldn't be read.".into()),
                _ => "No limits reported.".into(),
            });
            let plan = if gateway { None } else { text(&q["planName"]).filter(|p| !p.eq_ignore_ascii_case(&name)) };
            accounts.push(Account { key: "own".into(), provider: name.clone(), plan, limits: own, balance, silent, ..Default::default() });
        }
        let ours = q["source"] == "profile";
        Self { name, profile: if ours { id("profileId") } else { String::new() }, agent: if ours { String::new() } else { id("agentId") }, gateway, accounts }
    }

    fn named(q: &Value, cx: &App) -> Self {
        let shared = store(cx);
        let s = shared.read(cx);
        let id = |k: &str| q[k].as_str().unwrap_or_default().to_string();
        if q["source"] == "profile" {
            let profile = s.profile(&id("profileId"));
            return Self::read(q, profile.map_or_else(|| id("profileId"), |p| p.name.clone()), profile.map_or(&[], |p| p.models.as_slice()), now_ms());
        }
        Self::read(q, s.agent(&id("agentId")).map_or_else(|| id("agentId"), |a| a.name.clone()), &[], now_ms())
    }

    pub fn all(quotas: &Value, cx: &App) -> Vec<Self> {
        quotas.as_array().into_iter().flatten().map(|q| Self::named(q, cx)).collect()
    }

    /// The accounts a model spends. A gateway that does not say, or a model it routes by itself, has none.
    pub fn spends(&self, model: &str) -> Vec<&Account> {
        self.on().filter(|a| !self.gateway || a.spent_by(model)).collect()
    }

    fn on(&self) -> impl Iterator<Item = &Account> {
        self.accounts.iter().filter(|a| !a.off)
    }

    /// Its accounts by who runs them, the provider with the fullest first and each one's in their own order.
    pub fn providers(&self) -> Vec<Vec<&Account>> {
        let mut out: Vec<Vec<&Account>> = Vec::new();
        for a in self.on() {
            match out.iter_mut().find(|g| g[0].provider == a.provider) {
                Some(group) => group.push(a),
                None => out.push(vec![a]),
            }
        }
        let peak = |g: &[&Account]| g.iter().map(|a| a.peak()).fold(0., f32::max);
        out.sort_by(|a, b| peak(b).total_cmp(&peak(a)));
        out
    }

    pub fn face(&self, a: &Account, size: f32, cx: &App) -> AnyElement {
        if self.gateway && a.key != "own" { ui::picture(&a.logo, size, true, cx, || ui::initial(&a.provider, size).into_any_element()) } else { self.mark(size, cx) }
    }

    pub fn mark(&self, size: f32, cx: &App) -> AnyElement {
        if self.profile.is_empty() { Mark::Agent(self.agent.clone()).draw(size, cx) } else { Mark::Profile(self.profile.clone(), String::new()).draw(size, cx) }
    }
}

// ---- a thread's ----

/// Where the plan of a thread is read, when its profile names one.
pub fn path(s: &Session, cx: &App) -> Option<String> {
    store(cx).read(cx).profile(&s.profile_id).filter(|p| p.usage["kind"].as_str().is_some_and(|k| k != "none"))?;
    Some(format!("/api/quota/profile/{}", s.profile_id))
}

/// The plan of a thread, and which of its accounts are the thread's own.
#[derive(Clone)]
pub struct Spent {
    pub plan: Plan,
    /// By their place in the plan. None where the gateway's reading does not say.
    pub own: Vec<usize>,
    model: String,
}

impl Spent {
    pub fn of(s: &Session, cx: &App) -> Option<Self> {
        let plan = Plan::named(&*fetch(&path(s, cx)?, cx)?, cx);
        let shared = store(cx);
        let st = shared.read(cx);
        let mut on = s.clone();
        if on.model.is_empty() {
            on.model = st.profile(&s.profile_id).map(|p| p.default_model.clone()).unwrap_or_default();
        }
        Some(Self::told(plan, &on.model, st.model_label(&on)))
    }

    fn told(plan: Plan, id: &str, model: String) -> Self {
        let keys: Vec<&str> = plan.spends(id).iter().map(|a| a.key.as_str()).collect();
        let own = (0..plan.accounts.len()).filter(|n| keys.contains(&plan.accounts[*n].key.as_str())).collect();
        Self { own, model, plan }
    }

    /// The server is one that says which models spend which account.
    fn known(&self) -> bool {
        self.plan.accounts.iter().any(|a| !a.serves.is_empty())
    }

    /// The account to say in one figure: the first of the thread's own that is not used up. An older server
    /// does not say which are, and then it is the fullest of all.
    pub fn said(&self) -> Option<&Account> {
        let mut own = self.own.iter().map(|n| &self.plan.accounts[*n]).filter(|a| a.fullest().is_some());
        if self.own.is_empty() && !self.known() {
            return self.plan.on().filter(|a| a.fullest().is_some()).max_by(|a, b| a.peak().total_cmp(&b.peak()));
        }
        own.clone().find(|a| a.peak() < 1.).or_else(|| own.next())
    }

    /// That figure in words.
    pub fn tip(&self) -> String {
        match self.said().and_then(|a| Some((a, a.fullest()?))) {
            None => "Plan usage".into(),
            Some((a, l)) if self.own.is_empty() => format!("Fullest plan of {}: {}, {} {}", self.plan.name, a.provider, l.name, used(l)),
            Some((a, l)) => format!("{}: {} {}", a.provider, l.name, used(l)),
        }
    }

    /// Which plan the thread spends, where it could be one of several.
    pub fn why(&self) -> Option<String> {
        let first = self.plan.gateway.then(|| self.own.first())?;
        let Some(first) = first else {
            return Some(if self.known() { format!("{} reports no plan for {}.", self.plan.name, self.model) } else { format!("{} has several plans, and does not say which one {} spends.", self.plan.name, self.model) });
        };
        let more = if self.own.len() > 1 { format!(", which has {} accounts here", self.own.len()) } else { String::new() };
        Some(format!("{} spends {} through {}{more}.", self.model, self.plan.accounts[*first].provider, self.plan.name))
    }

    /// These accounts by who runs them, each provider once and in the order it is first met.
    fn grouped(&self, accounts: impl Iterator<Item = usize>) -> Vec<Vec<usize>> {
        let mut out: Vec<Vec<usize>> = Vec::new();
        for n in accounts {
            match out.iter_mut().find(|g| self.plan.accounts[g[0]].provider == self.plan.accounts[n].provider) {
                Some(group) => group.push(n),
                None => out.push(vec![n]),
            }
        }
        out
    }

    /// What the thread does not spend, by provider.
    pub fn others(&self) -> Vec<Vec<usize>> {
        self.grouped((0..self.plan.accounts.len()).filter(|n| !self.own.contains(n) && !self.plan.accounts[*n].off))
    }

    pub fn at(&self, group: &[usize]) -> Vec<&Account> {
        group.iter().map(|n| &self.plan.accounts[*n]).collect()
    }
}

pub fn usage_page() -> Route {
    Route::Settings("usage".into())
}

// ---- how it is drawn ----

pub fn tone(part: f32, c: &Colors) -> Hsla {
    if part >= 0.9 { c.destructive } else if part >= 0.75 { c.warning } else { c.tint }
}

fn used(l: &Limit) -> String {
    if l.unlimited { "No limit".into() } else { format!("{:.0}% used", l.used * 100.) }
}

/// The word for one that is nearly gone.
pub fn alarm(peak: f32, c: &Colors) -> Option<Div> {
    let word = match peak {
        p if p >= 1. => "Used up",
        p if p >= 0.9 => "Nearly used up",
        p if p >= 0.75 => "Getting full",
        _ => return None,
    };
    Some(ui::state(word, tone(peak, c)))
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

pub fn badge(plan: &str, c: &Colors) -> Div {
    ui::badge(plan_name(plan), c.lift, c.muted_fg).max_w(px(150.))
}

/// Who runs it, which plan it is and whose login.
pub fn head(plan: &Plan, a: &Account, c: &Colors, cx: &App) -> Div {
    row()
        .w_full()
        .gap(px(10.))
        .child(plan.face(a, 28., cx))
        .child(
            col()
                .flex_1()
                .min_w_0()
                .child(row().gap(px(8.)).child(div().min_w_0().truncate().text_size(px(14.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(a.provider.clone())).children(a.plan.as_ref().map(|p| badge(p, c))))
                .when(!a.who.is_empty(), |d| d.child(div().truncate().text_size(px(12.5)).line_height(px(18.)).text_color(c.muted_fg).child(a.who.clone()))),
        )
}

/// Each limit: what it covers, how much is used, and when it starts over.
pub fn bars(id: &str, a: &Account, c: &Colors, window: &mut Window, cx: &mut App) -> Div {
    let now = now_ms();
    col()
        .w_full()
        .gap(px(12.))
        .children(a.silent.clone().map(|why| div().text_size(px(12.5)).line_height(px(18.)).text_color(c.muted_fg).child(why)))
        .children(a.balance.clone().map(|b| row().gap(px(12.)).text_size(px(13.)).child(div().flex_1().text_color(c.muted_fg).child("Balance")).child(div().font_weight(FontWeight::MEDIUM).child(b))))
        .children(a.limits.iter().enumerate().map(|(n, l)| {
            let tone = tone(l.used, c);
            let resets = l.resets_at.filter(|at| *at > now).map(|at| format!("Resets in {}", left(at - now))).or(l.resets_label.as_ref().map(|r| format!("Resets {r}")));
            let early = runs_out(l, now).map(|ms| format!("Runs out in {}", left(ms)));
            let said = [Some(format!("{}: {}", l.name, used(l))), l.amount.clone(), early.clone(), resets.clone()].into_iter().flatten().collect::<Vec<_>>().join(", ");
            let foot = l.amount.is_some() || resets.is_some() || early.is_some();
            let name = format!("{id}-{}-{n}", a.key);
            col()
                .id(SharedString::from(name.clone()))
                .role(Role::Group)
                .aria_label(said)
                .w_full()
                .gap(px(6.))
                .child(
                    row()
                        .gap(px(12.))
                        .text_size(px(13.))
                        .line_height(px(18.))
                        .child(div().flex_1().min_w_0().truncate().child(l.name.clone()))
                        .child(div().flex_shrink_0().font_weight(FontWeight::MEDIUM).when(l.used >= 0.75 && !l.unlimited, |d| d.text_color(tone)).child(used(l))),
                )
                .when(!l.unlimited, |d| d.child(ui::meter(SharedString::from(format!("{name}-bar")), l.used, if l.used > 0. { tone } else { c.lift }, c, window, cx)))
                .when(foot, |d| {
                    d.child(
                        div()
                            .flex()
                            .flex_wrap()
                            .justify_between()
                            .gap_x(px(12.))
                            .text_size(px(12.))
                            .line_height(px(17.))
                            .text_color(c.muted_fg)
                            .child(div().child(l.amount.clone().unwrap_or_default()))
                            .child(row().gap(px(4.)).children(early.map(|e| div().text_color(c.destructive).child(if resets.is_some() { format!("{e} \u{b7}") } else { e }))).children(resets)),
                    )
                })
        }))
}

/// All of one account.
pub fn whole(id: &str, plan: &Plan, a: &Account, c: &Colors, window: &mut Window, cx: &mut App) -> Div {
    let head = head(plan, a, c, cx);
    col().w_full().gap(px(12.)).child(head).child(bars(id, a, c, window, cx))
}

/// All there is at one provider: its name once, then each login with its limits.
pub fn group(id: &str, plan: &Plan, accounts: &[&Account], c: &Colors, window: &mut Window, cx: &mut App) -> Div {
    if let [one] = accounts {
        return whole(id, plan, one, c, window, cx);
    }
    let face = plan.face(accounts[0], 28., cx);
    col().w_full().gap(px(12.)).child(row().w_full().gap(px(10.)).child(face).child(title(accounts, c).flex_1())).children(logins(id, accounts, c, window, cx))
}

/// Who runs these, and how many there are when it is more than one.
fn title(accounts: &[&Account], c: &Colors) -> Div {
    row()
        .min_w_0()
        .gap(px(8.))
        .child(div().min_w_0().truncate().text_size(px(14.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(accounts[0].provider.clone()))
        .when(accounts.len() > 1, |d| d.child(div().flex_shrink_0().text_size(px(12.5)).text_color(c.muted_fg).child(ui::plural(accounts.len(), "account"))))
}

/// What a line says of one provider: its plan and login, or how many logins, and how full the fullest is.
pub fn sum(accounts: &[&Account]) -> (String, String) {
    if let [one] = accounts {
        return (one.detail(), one.says());
    }
    let read: Vec<&&Account> = accounts.iter().filter(|a| a.fullest().is_some()).collect();
    let says = match read.iter().max_by(|a, b| a.peak().total_cmp(&b.peak())) {
        None => accounts[0].says(),
        Some(most) if read.iter().all(|a| a.says() == most.says()) => most.says(),
        Some(most) => format!("Up to {}", most.says()),
    };
    (ui::plural(accounts.len(), "account"), says)
}

/// One provider on a line, for those that are not what is being looked at.
pub fn line(plan: &Plan, accounts: &[&Account], c: &Colors, cx: &App) -> Div {
    let a = accounts[0];
    let peak = accounts.iter().map(|a| a.peak()).fold(0., f32::max);
    let (detail, says) = sum(accounts);
    row()
        .w_full()
        .gap(px(10.))
        .child(plan.face(a, 20., cx))
        .child(col().flex_1().min_w_0().child(div().truncate().text_size(px(13.)).line_height(px(18.)).child(a.provider.clone())).when(!detail.is_empty(), |d| d.child(div().truncate().text_size(px(12.)).line_height(px(16.)).text_color(c.muted_fg).child(detail))))
        .child(div().flex_shrink_0().text_size(px(12.)).text_color(if peak >= 0.75 { tone(peak, c) } else { c.muted_fg }).child(says))
}

/// The thread's own accounts, and why they are its own. What it does not spend is the caller's to add.
pub fn own(id: &str, spent: &Spent, window: &mut Window, cx: &mut App) -> Div {
    let c = colors(cx);
    col()
        .w_full()
        .gap(px(14.))
        .children(spent.why().map(|w| div().text_size(px(12.5)).line_height(px(18.)).text_color(c.muted_fg).child(w)))
        .children(spent.grouped(spent.own.iter().copied()).iter().map(|g| group(id, &spent.plan, &spent.at(g), &c, window, cx)))
}

/// A gateway on the Usage page: what it is, a card for each provider behind it, and what is turned off.
pub fn gateway(plan: &Plan, c: &Colors, window: &mut Window, cx: &mut App) -> Div {
    let groups = plan.providers();
    let accounts: usize = groups.iter().map(Vec::len).sum();
    let off: Vec<String> = plan.accounts.iter().filter(|a| a.off).map(|a| if a.who.is_empty() { a.provider.clone() } else { format!("{} ({})", a.provider, a.who) }).collect();
    let odd = groups.len() % 2 == 1 && groups.len() > 1;
    let mark = plan.mark(28., cx);
    let cards: Vec<AnyElement> = groups.iter().map(|g| provider(plan, g, c, window, cx)).collect();
    col()
        .w_full()
        .gap(px(12.))
        .child(
            row().px(px(4.)).pt(px(8.)).gap(px(10.)).child(mark).child(
                col()
                    .flex_1()
                    .min_w_0()
                    .child(div().truncate().text_size(px(14.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(plan.name.clone()))
                    .child(div().text_size(px(12.5)).line_height(px(18.)).text_color(c.muted_fg).child(format!("Gateway to {} at {}. A thread spends the provider its model runs on.", ui::plural(accounts, "account"), ui::plural(groups.len(), "provider")))),
            ),
        )
        .child(shelf(cards, odd))
        .when(!off.is_empty(), |d| d.child(ui::rows(c, vec![ui::setting(format!("{} turned off", ui::plural(off.len(), "account")), off.join(", "), c, ui::state("Off", c.muted_fg))])))
}

/// Cards side by side where the page has room for two. An odd one keeps its half.
pub fn shelf(cards: Vec<AnyElement>, odd: bool) -> Div {
    div().flex().flex_wrap().w_full().gap(px(12.)).children(cards).when(odd, |d| d.child(div().flex_grow_1().flex_shrink_1().flex_basis(px(340.))))
}

fn frame(c: &Colors) -> Div {
    ui::card(c).flex_grow_1().flex_shrink_1().flex_basis(px(340.)).min_w_0().p(px(16.)).gap(px(14.))
}

/// A plan that is one account.
pub fn single(plan: &Plan, a: &Account, c: &Colors, window: &mut Window, cx: &mut App) -> AnyElement {
    let head = head(plan, a, c, cx);
    frame(c).child(row().items_start().gap(px(12.)).child(div().flex_1().min_w_0().child(head)).children(alarm(a.peak(), c))).child(bars(&format!("plan-{}", plan.name), a, c, window, cx)).into_any_element()
}

/// Who spends it, by the names the profile gives its models.
fn purpose(a: &Account) -> Option<String> {
    let models = a.models.as_ref()?;
    Some(match models.as_slice() {
        [] => "No model of this profile spends it".into(),
        [one] => format!("Used by {one}"),
        [one, two] => format!("Used by {one} and {two}"),
        [one, two, rest @ ..] => format!("Used by {one}, {two} and {} more", rest.len()),
    })
}

/// Each login at one provider, under a rule from the one before.
fn logins(id: &str, accounts: &[&Account], c: &Colors, window: &mut Window, cx: &mut App) -> Vec<Div> {
    accounts
        .iter()
        .map(|a| {
            // An untouched one is a line: three empty bars say no more than its name does.
            let quiet = a.peak() == 0. && a.balance.is_none() && !a.limits.iter().any(|l| l.unlimited);
            let facts = match &a.silent {
                Some(why) => why.clone(),
                None => a.limits.iter().map(|l| l.amount.as_ref().map_or_else(|| l.name.clone(), |x| format!("{}: {x}", l.name))).collect::<Vec<_>>().join(", "),
            };
            let who = if a.who.is_empty() { "Account".to_string() } else { a.who.clone() };
            col()
                .w_full()
                .gap(px(10.))
                .pt(px(12.))
                .border_t_1()
                .border_color(c.rim)
                .child(
                    row()
                        .gap(px(8.))
                        .child(div().min_w_0().truncate().text_size(px(13.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(who))
                        .children(a.plan.as_ref().map(|p| badge(p, c)))
                        .child(div().flex_1())
                        .when(quiet, |d| d.child(if a.silent.is_some() { ui::state("No reading", c.muted_fg) } else { ui::state("Unused", c.success) })),
                )
                .map(|d| if quiet { d.child(div().text_size(px(12.5)).line_height(px(18.)).text_color(c.muted_fg).child(facts)) } else { d.child(bars(id, a, c, window, cx)) })
        })
        .collect()
}

/// One provider behind a gateway, with every account there is at it.
fn provider(plan: &Plan, accounts: &[&Account], c: &Colors, window: &mut Window, cx: &mut App) -> AnyElement {
    let first = accounts[0];
    let peak = accounts.iter().map(|a| a.peak()).fold(0., f32::max);
    let face = plan.face(first, 28., cx);
    frame(c)
        .child(
            row()
                .items_start()
                .gap(px(10.))
                .child(face)
                .child(
                    col()
                        .flex_1()
                        .min_w_0()
                        .child(title(accounts, c))
                        .children(purpose(first).map(|p| div().text_size(px(12.5)).line_height(px(18.)).text_color(c.muted_fg).child(p))),
                )
                .children(alarm(peak, c)),
        )
        .children(logins(&format!("plan-{}", plan.name), accounts, c, window, cx))
        .into_any_element()
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use serde_json::json;

    const DAY: i64 = 24 * HOUR;

    fn gate() -> Plan {
        let w = |group: &str, label: &str, used: f64| json!({"group": group, "label": label, "used": used * 10., "cap": 1000, "usedPercent": used, "resetsAt": 5});
        let model = |id: &str, label: &str| Model { id: id.into(), label: label.into(), ..Default::default() };
        Plan::read(
            &json!({"source": "profile", "status": "subscription", "planName": "9Router", "windows": [w("g1", "free_requests", 0.), w("g2", "Flash", 99.), w("g2", "Weekly", 99.), w("g2", "Day", 12.), w("g5", "Credits", 100.)], "accounts": [
                {"id": "1", "name": "(x)", "group": "g1", "providerLabel": "OpenRouter", "plan": "OpenRouter", "serves": ["openrouter"]},
                {"id": "2", "name": "y", "group": "g2", "providerLabel": "Antigravity", "serves": ["antigravity", "ag"]},
                {"id": "3", "name": "Claude (z)", "group": "g3", "providerLabel": "Claude", "plan": "max", "state": "Needs admin", "serves": ["claude", "cc"]},
                {"id": "4", "name": "off", "group": "g4", "providerLabel": "Codex", "disabled": true, "serves": ["codex", "cx"]},
                {"id": "5", "name": "w", "group": "g5", "providerLabel": "Antigravity", "serves": ["antigravity", "ag"]},
            ]}),
            "gate".into(),
            &[model("ag/one", "One"), model("cx/two", "")],
            0,
        )
    }

    #[test]
    fn a_gateway_is_its_accounts_by_provider() {
        let gate = gate();
        assert_eq!(gate.providers().iter().map(|g| (g[0].provider.as_str(), g.iter().map(|a| a.who.as_str()).collect())).collect::<Vec<(_, Vec<_>)>>(), [("Antigravity", vec!["y", "w"]), ("OpenRouter", vec!["x"]), ("Claude", vec!["z"])]);
        assert_eq!(gate.accounts[1].limits.iter().map(|l| l.name.as_str()).collect::<Vec<_>>(), ["Flash and Weekly limit", "Daily limit"]);
        assert_eq!((gate.accounts[0].limits[0].name.as_str(), gate.accounts[0].plan.as_deref()), ("Free requests", None));
        assert_eq!((gate.accounts[2].detail().as_str(), gate.accounts[2].silent.as_deref()), ("Max plan \u{b7} z", Some("Needs admin")));
        assert_eq!(gate.accounts[1].models.as_deref(), Some(&["One".to_string()][..]));
        assert_eq!(purpose(&gate.accounts[0]).as_deref(), Some("No model of this profile spends it"));
    }

    #[test]
    fn a_thread_spends_the_provider_its_model_runs_on() {
        let on = |id: &str| Spent::told(gate(), id, "Model".into());
        let ours = on("ag/one");
        assert_eq!((ours.own.clone(), ours.others()), (vec![1, 4], vec![vec![0], vec![2]]));
        // Two logins at one provider are one line.
        let claude = on("cc/three");
        assert_eq!((claude.own.clone(), claude.others()), (vec![2], vec![vec![0], vec![1, 4]]));
        assert_eq!(sum(&claude.at(&[1, 4])), ("2 accounts".into(), "Up to 100% used".into()));
        assert_eq!(sum(&claude.at(&[0])), ("x".into(), "0% used".into()));
        assert_eq!(ours.tip(), "Antigravity: Flash and Weekly limit 99% used");
        assert_eq!(ours.why().as_deref(), Some("Model spends Antigravity through gate, which has 2 accounts here."));
        // One that is turned off is not spent, and an id with no provider in it says nothing.
        assert!(on("cx/two").own.is_empty() && on("one").own.is_empty());
        assert_eq!((on("one").tip().as_str(), on("one").why().as_deref()), ("Plan usage", Some("gate reports no plan for Model.")));
        // A server from before it said so.
        let mut old = gate();
        old.accounts.iter_mut().for_each(|a| a.serves.clear());
        assert_eq!(Spent::told(old, "ag/one", "Model".into()).tip(), "Fullest plan of gate: Antigravity, Credits 100% used");
    }

    #[test]
    fn a_plan_of_its_own_is_the_threads_whatever_the_model() {
        let plan = Plan::read(&json!({"source": "profile", "status": "subscription", "planName": "Pro", "windows": [{"label": "5h", "usedPercent": 40}]}), "Kimi".into(), &[], 0);
        let spent = Spent::told(plan, "anything", "Anything".into());
        assert_eq!((spent.own.clone(), spent.why(), spent.tip().as_str()), (vec![0], None, "Kimi: 5-hour limit 40% used"));
        let refused = Plan::read(&json!({"source": "agent", "status": "error", "error": "No limits came back", "windows": []}), "Codex".into(), &[], 0);
        assert_eq!((refused.gateway, refused.accounts[0].silent.as_deref()), (false, Some("No limits came back")));
    }

    #[test]
    fn a_limit_says_how_long_it_runs() {
        let name = |label: &str| limit_name(label, None).0;
        assert_eq!(["5h", "Session (5h)", "weekly (7d)", "weekly fable (7d)", "Spark (Weekly)", "Current session", "Current week (all models)"].map(name), ["5-hour limit", "5-hour limit", "Weekly limit", "Fable, weekly", "Spark, weekly", "5-hour limit", "All models, weekly"]);
        assert_eq!(["Credits", "free_requests", "Gemini (Flash / Pro)", "Requests (5 hour)"].map(name), ["Credits", "Free requests", "Gemini (Flash / Pro)", "Requests, 5-hour"]);
        assert_eq!(limit_name("5h", Some(4 * HOUR)), ("5-hour limit".into(), Some(300)));
        assert_eq!(limit_name("5h", Some(14 * DAY)), ("Usage limit".into(), None), "it does not start over in five hours");
    }

    #[test]
    fn a_login_does_not_repeat_its_provider() {
        assert_eq!([login("Claude (me)", "Claude"), login("(a@b.c (Github))", "OpenRouter"), login("(a) b (c)", "X"), login("google-me", "Command Code"), login("Codex", "Codex"), login("Claudette", "Claude")], ["me", "a@b.c (Github)", "(a) b (c)", "google-me", "", "Claudette"]);
    }

    #[test]
    fn a_fast_spend_says_when_it_ends() {
        let limit = |used: f32, resets_at: i64| Limit { name: String::new(), used, amount: None, resets_at: Some(resets_at), resets_label: None, minutes: Some(100), unlimited: false };
        // Half the window gone and 80% used: the last fifth lasts an eighth of the window.
        assert_eq!(runs_out(&limit(0.8, 50 * 60_000), 0).map(|ms| (ms + 500) / 1_000), Some(750));
        assert_eq!(runs_out(&limit(0.3, 50 * 60_000), 0), None);
        assert_eq!(runs_out(&limit(0.8, 95 * 60_000), 0), None);
        assert_eq!([left(5 * 60_000), left(80 * 60_000), left(4 * DAY + HOUR)], ["5m", "1h 20m", "4d 1h"]);
    }
}
