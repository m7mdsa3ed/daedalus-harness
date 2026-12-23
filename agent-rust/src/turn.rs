//! One `session/prompt`, from the words to the answer.
//!
//! A turn is attempts. Each runs the step loop until the model is done; one
//! that fails keeps every step that finished, waits and tries again, and when
//! it is out of tries *holds* rather than ends, so the model can be changed and
//! the twenty calls already made are not made again.

use crate::app::Agent;
use crate::background;
use crate::commands;
use crate::compaction;
use crate::engine::{self, Driver, Outcome, Run};
use crate::error::{Failure, RpcError};
use crate::goal::{self, Action, Goal, GoalPrompt};
use crate::messages::{self, kind, settled, text_of, user, without_open_calls};
use crate::metering::{Meter, Wait};
use crate::prompt::{self, Situation};
use crate::provider::{Call, Request};
use crate::session::{Release, Session};
use crate::title;
use crate::tools::{self, Rt, ToolSet};
use crate::trace::{Section, Tracer};
use crate::updates::{Emitter, chunk, user_chunk};
use crate::util::{Json, clip, iso, now_ms, uuid};
use futures::future::LocalBoxFuture;
use serde_json::{Map, Value, json};
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::LazyLock;
use std::time::{Duration, Instant};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

/// A summary that is itself near the window buys nothing, and a turn that keeps
/// crossing the line would summarize for ever.
const MAX_MID_TURN_COMPACTIONS: u32 = 3;
pub const MAX_RETRIES: u32 = 4;

pub const PAUSE_METHOD: &str = "_daedalus/session/pause";
pub const RESUME_METHOD: &str = "_daedalus/session/resume";
pub const PAUSED: &str = "_daedalus/session/paused";
pub const PAUSE_CAPABILITY: &str = "daedalus/pause";
pub const RETRY: &str = "_daedalus/session/retry";
pub const RETRY_NOW_METHOD: &str = "_daedalus/session/retry_now";
pub const RETRY_NOW_CAPABILITY: &str = "daedalus/retry-now";

/// What a turn keeps account of, its subagents' calls included.
#[derive(Default)]
pub struct Books {
    pub meter: Meter,
    pub tracer: Tracer,
}

/// What goes in front of the conversation: the tools, and the prompt that names
/// them. One builder, because a compaction sends the turn's own and has to
/// match it byte for byte.
pub fn prefix(rt: &Rt) -> (ToolSet, Vec<Section>, String) {
    let set = tools::build(rt);
    let base = set.base();
    let situation = Situation { tools: &base, delegate: set.delegate(), subagent: rt.subagent };
    let sections = prompt::sections(&rt.session, &rt.agent.env, &situation);
    let system = prompt::join(&sections);
    (set, sections, system)
}

/* ---- the prompt ---- */

/// The words of a prompt, and what in it is not words.
fn read_prompt(blocks: &[Value]) -> (String, Vec<Value>) {
    let mut words: Vec<String> = Vec::new();
    let mut media = Vec::new();
    for block in blocks {
        match kind(block) {
            "text" => words.push(block.text("text").unwrap_or_default().into()),
            "resource_link" => words.push(format!("@{}", block.text("uri").unwrap_or_default())),
            "resource" => {
                let inner = &block["resource"];
                if let Some(text) = inner.text("text") {
                    words.push(format!("<attached uri=\"{}\">\n{text}\n</attached>", inner.text("uri").unwrap_or_default()));
                }
            }
            "image" | "audio" => {
                media.push(json!({ "type": "file", "mediaType": block["mimeType"], "data": block["data"] }));
            }
            _ => {}
        }
    }
    (words.join("\n").trim().into(), media)
}

fn with_media(text: &str, media: &[Value]) -> Value {
    if media.is_empty() {
        return user(text);
    }
    let mut content = vec![json!({ "type": "text", "text": text })];
    content.extend(media.iter().cloned());
    user(content)
}

pub async fn prompt(agent: &Rc<Agent>, session: &Rc<Session>, blocks: &[Value], cancel: CancellationToken) -> Result<Value, RpcError> {
    /* A compaction between turns has no turn to hold it, so the prompt waits:
       joined to a history being summarized, it would go with it. */
    let compacting = session.compacting.borrow().clone();
    if let Some(done) = compacting {
        done.cancelled().await;
    }
    let (text, media) = read_prompt(blocks);
    // Read before any command of the workspace's, so none can shadow it.
    let goal_prompt = goal::parse_prompt(&text);
    let mut words = text.clone();
    if goal_prompt.is_none() {
        let commands = session.commands.borrow().clone();
        if let Some(expanded) = commands::expand(&commands, &text).await {
            words = expanded;
        }
    }
    let emit = Emitter::new(&agent.peer, &agent.store, &session.id);

    /* A prompt that lands in a running turn steers it: the words join at the
       next step, and its answer is that turn's. */
    if session.turn_active.get() {
        let (tx, rx) = oneshot::channel();
        session.parked.borrow_mut().push(tx);
        match goal_prompt {
            Some(command) => steer_goal(session, &emit, command, &media),
            None => session.steers.borrow_mut().push(with_media(&words, &media)),
        }
        return rx.await.unwrap_or_else(|_| Err(RpcError::closed()));
    }
    if let Some(command) = goal_prompt {
        match goal_command(session, &emit, command, &text) {
            Some(run) => words = run,
            None => return Ok(json!({ "stopReason": "end_turn" })),
        }
    }

    session.turn_active.set(true);
    session.goal_halt.set(false);
    let abort = CancellationToken::new();
    session.abort.replace(Some(abort.clone()));
    /* A dropped connection, or a request called off, is a cancel through the
       one door: the pause and the hold go with the turn. */
    let watch = {
        let (session, abort) = (session.clone(), abort.clone());
        tokio::task::spawn_local(async move {
            cancel.cancelled().await;
            if !abort.is_cancelled() {
                session.cancel();
            }
        })
    };
    let books = Rc::new(Books::default());
    let rt = Rt { agent: agent.clone(), session: session.clone(), emit: emit.clone(), books: books.clone(), subagent: false };
    let turn = Turn {
        rt,
        abort,
        goal: GoalRun::default(),
        retrying: Cell::new(false),
        compactions: Cell::new(0),
        compaction_dead: Cell::new(false),
    };
    let result = turn.run(&text, with_media(&words, &media)).await;
    turn.finish_goal();
    turn.clear_retry();
    watch.abort();
    let answer = match result {
        Ok(stop) => {
            let usage = books.meter.usage().unwrap_or_default();
            Ok(json!({ "stopReason": stop, "usage": usage, "_meta": books.meter.meta() }))
        }
        Err(err) => {
            crate::log!("turn failed: {}: {}", err.name, err.text());
            Err(with_spend(&err, &books.meter))
        }
    };
    session.turn_active.set(false);
    session.abort.replace(None);
    // Media from a tool the model never got another step to look at.
    if let Some(mcp) = &*session.mcp.borrow() {
        mcp.media.borrow_mut().clear();
    }
    /* Steering too late to join a step is context for the next turn rather than
       words that vanish. A job's notice is not: nothing would act on it, so it
       goes out as one between turns does. */
    let late = session.steers.take();
    if !late.is_empty() {
        agent.store.append_messages(&session.id, &late);
        session.messages.borrow_mut().extend(late);
    }
    for parked in session.parked.take() {
        let _ = parked.send(answer.clone());
    }
    background::flush_idle_notices(session, &emit);
    answer
}

/// A turn that failed still spent what it spent, and says so on its error.
fn with_spend(err: &Failure, meter: &Meter) -> RpcError {
    let Some(usage) = meter.usage() else { return RpcError::internal(err.message.clone()) };
    let mut spend = json!({ "usage": usage });
    if let Some(generation) = meter.reading() {
        spend["generation"] = generation;
    }
    RpcError { code: -32603, message: err.message.clone(), data: Some(json!({ "daedalus": spend })) }
}

/* ---- /goal ---- */

fn reply(emit: &Emitter, text: &str) {
    emit.update(chunk("agent_message_chunk", text, &uuid()));
}

/// A `/goal` with no turn open. Answers what to hand the model, or `None` when
/// changing or reading the goal was all of it.
fn goal_command(session: &Session, emit: &Emitter, command: GoalPrompt, text: &str) -> Option<String> {
    let had = session.goal.borrow().is_some();
    let runs = match &command {
        GoalPrompt::Act(Action::Set(_)) => true,
        GoalPrompt::Act(Action::Resume) => had,
        _ => false,
    };
    if !runs {
        // The user's words, for a replay; the model never sees this exchange.
        emit.record(user_chunk(text));
    }
    let action = match command {
        GoalPrompt::Status => {
            reply(emit, &Goal::describe(session.goal.borrow().as_ref()));
            return None;
        }
        GoalPrompt::Invalid(why) => {
            reply(emit, &format!("Goal not set: {why}."));
            return None;
        }
        GoalPrompt::Act(action) => action,
    };
    if action == Action::Resume && !had {
        reply(emit, "No goal to resume. Start one with `/goal <objective>`.");
        return None;
    }
    session.act_on_goal(&action);
    let goal = session.goal.borrow();
    emit.goal(goal.as_ref());
    match (action, goal.as_ref()) {
        (Action::Set(_), Some(goal)) => Some(goal.kickoff()),
        (Action::Resume, Some(goal)) => Some(goal.continuation()),
        (action, _) => {
            let paused = action == Action::Pause;
            reply(emit, if !had { "No goal is set." } else if paused { "Goal paused." } else { "Goal cleared." });
            None
        }
    }
}

/// A `/goal` into a running turn changes the goal now, and the loop reads it at
/// its next boundary.
fn steer_goal(session: &Session, emit: &Emitter, command: GoalPrompt, media: &[Value]) {
    match command {
        GoalPrompt::Status => reply(emit, &Goal::describe(session.goal.borrow().as_ref())),
        GoalPrompt::Invalid(why) => reply(emit, &format!("Goal not set: {why}.")),
        GoalPrompt::Act(action) => {
            session.act_on_goal(&action);
            let goal = session.goal.borrow();
            if let (Action::Set(_), Some(goal)) = (&action, goal.as_ref()) {
                session.steers.borrow_mut().push(with_media(&goal.kickoff(), media));
            }
            emit.goal(goal.as_ref());
        }
    }
}

/// This turn's share of the goal: what the cap counts, so a resume grants a
/// fresh allowance.
#[derive(Default)]
struct GoalRun {
    runs: Cell<u32>,
    touched: Cell<bool>,
    mark: Cell<Option<(u64, Instant)>>,
}

/* ---- the turn ---- */

struct Turn {
    rt: Rt,
    abort: CancellationToken,
    goal: GoalRun,
    /// A retry was announced and not taken back.
    retrying: Cell<bool>,
    compactions: Cell<u32>,
    /// The summarizer failed once this turn; asking again at every boundary
    /// would be the rest of it.
    compaction_dead: Cell<bool>,
}

/// The turn's side of the step loop, for one attempt.
struct Root<'a> {
    turn: &'a Turn,
    sections: Vec<Section>,
    compact: Cell<bool>,
    /// Asked for by a person: it spends none of the automatic allowance.
    manual: Cell<bool>,
    /// What joined during this attempt. Already on disk, so an attempt that is
    /// undone has to put it back.
    joined: RefCell<Vec<Value>>,
}

impl Driver for Root<'_> {
    fn boundary(&self) -> LocalBoxFuture<'_, Result<Vec<Value>, Failure>> {
        Box::pin(async {
            let (turn, session) = (self.turn, &self.turn.rt.session);
            turn.rt.books.meter.during(Wait::Held, session.gate(&turn.abort)).await?;
            /* The window is crossed *inside* a turn, by its own tool results.
               This boundary is the only place the history is whole. */
            if session.compact_requested.take() {
                self.compact.set(true);
                self.manual.set(true);
            } else if !turn.compaction_dead.get()
                && turn.compactions.get() < MAX_MID_TURN_COMPACTIONS
                && compaction::needed(session, &turn.rt.agent.env)
            {
                self.compact.set(true);
            }
            Ok(self.drain())
        })
    }
    fn stop(&self) -> bool {
        self.compact.get() || self.turn.rt.session.goal_halt.get()
    }
    fn called(&self, call: &Call, request: &Request) {
        let books = &self.turn.rt.books;
        books.meter.record(call);
        books.meter.span(call);
        self.turn.rt.emit.update(books.tracer.record(call, request, "turn", None, &self.sections));
    }
    fn waits(&self) -> Map<String, Value> {
        self.turn.rt.books.meter.take_waits()
    }
}

impl Root<'_> {
    /// Take what has arrived for the model: steers, ended jobs, and the media
    /// tools returned. Recorded as it is taken, where it landed.
    fn drain(&self) -> Vec<Value> {
        let rt = &self.turn.rt;
        let mut joined: Vec<Value> = media_message(rt).into_iter().collect();
        for steer in rt.session.steers.take() {
            rt.emit.record(user_chunk(&text_of(&steer)));
            joined.push(steer);
        }
        // News to the client too, unlike a steer it drew itself.
        for notice in rt.session.notices.take() {
            rt.emit.update(user_chunk(&notice));
            joined.push(user(notice));
        }
        if !joined.is_empty() {
            rt.agent.store.append_messages(&rt.session.id, &joined);
            rt.session.messages.borrow_mut().extend(joined.iter().cloned());
            self.joined.borrow_mut().extend(joined.iter().cloned());
        }
        joined
    }
}

/// The media MCP tools returned since the last step, as a message: a tool's own
/// carries text only. A model whose catalog lists what it takes is sent nothing
/// else; one the catalog is silent on is.
fn media_message(rt: &Rt) -> Option<Value> {
    let pending = rt.session.mcp.borrow().as_ref()?.media.take();
    let accepts = rt.agent.env.model_modalities.get(&*rt.session.model.borrow());
    let takes = |media: &str| accepts.is_none_or(|kinds| kinds.iter().any(|k| media.split('/').next() == Some(k)));
    let shown: Vec<_> = pending.into_iter().filter(|m| takes(&m.media_type)).collect();
    if shown.is_empty() {
        return None;
    }
    let mut names: Vec<&str> = shown.iter().map(|m| m.tool.as_str()).collect();
    names.dedup();
    let mut content = vec![json!({ "type": "text", "text": format!(
        "[Media returned by {}. A tool result carries text only, so it is attached here — this is not a message from the user.]", names.join(", ")
    ) })];
    content.extend(shown.iter().map(|m| json!({ "type": "file", "mediaType": m.media_type, "data": m.data })));
    Some(user(content))
}

impl Turn {
    async fn run(&self, text: &str, message: Value) -> Result<&'static str, Failure> {
        let (rt, session) = (&self.rt, &self.rt.session);
        let store = &rt.agent.store;
        self.name(text);
        /* Before the message joins: a summarizer must not eat what was just
           typed, and the barrier has to land in front of it. */
        if compaction::needed(session, &rt.agent.env) {
            self.compact().await?;
        }
        store.append_messages(&session.id, std::slice::from_ref(&message));
        session.messages.borrow_mut().push(message);
        // The client drew it; only a load has to be told.
        rt.emit.record(user_chunk(text));
        self.begin_goal_run();

        let mut attempt = 0;
        loop {
            let before = session.messages.borrow().len();
            let root = Root {
                turn: self,
                sections: Vec::new(),
                compact: Cell::new(false),
                manual: Cell::new(false),
                joined: RefCell::default(),
            };
            let (outcome, root) = self.attempt(root).await;
            let failure = match outcome.error.or_else(|| self.refused(&outcome.finish)) {
                None if outcome.aborted => {
                    self.keep(outcome.generated);
                    return Ok("cancelled");
                }
                None => {
                    self.clear_retry();
                    self.keep(outcome.generated);
                    match self.after(&root, &outcome.finish).await? {
                        Some(stop) => return Ok(stop),
                        None => {
                            attempt = 0;
                            continue;
                        }
                    }
                }
                Some(failure) => failure,
            };
            /* The attempt is over. What finished is kept; the half-written rest
               was never on disk, and not writing it is the only undo an
               append-only log has. */
            let whole = settled(&outcome.generated);
            {
                let mut messages = session.messages.borrow_mut();
                messages.truncate(before);
                messages.extend(root.joined.take());
                messages.extend(outcome.generated[..whole].iter().cloned());
            }
            store.append_messages(&session.id, &outcome.generated[..whole]);
            store.touch(&session.id, None);
            if self.abort.is_cancelled() {
                return Ok("cancelled");
            }
            if retriable(&failure) && attempt < MAX_RETRIES {
                attempt += 1;
                self.back_off(&failure, attempt).await;
                continue;
            }
            self.clear_retry();
            if !session.hold_on_error {
                return Err(failure);
            }
            match self.hold(&failure).await {
                Release::Released => attempt = 0,
                // A Stop on a held turn is a clean ending, never a failure.
                Release::Cancelled => return Ok("cancelled"),
            }
        }
    }

    async fn attempt<'a>(&'a self, mut root: Root<'a>) -> (Outcome, Root<'a>) {
        let (rt, session) = (&self.rt, &self.rt.session);
        let model = session.model();
        if model.is_empty() {
            let error = Failure::new("No model configured: the profile names no model and DAEDALUS_AGENT_MODEL is empty");
            return (Outcome { error: Some(error), ..Outcome::default() }, root);
        }
        let (tools, sections, system) = prefix(rt);
        root.sections = sections;
        rt.books.tracer.begin("turn", None);
        let run = Run {
            rt,
            tools: &tools,
            request: Request {
                model,
                system: Some(system),
                effort: session.effort.get(),
                max_output: rt.agent.env.max_output_tokens,
                thread: Some(session.id.clone()),
                ..Request::default()
            },
            messages: session.messages.borrow().clone(),
            abort: self.abort.clone(),
            driver: &root,
            announces: rt.agent.claims(&["subagents"]),
        };
        (engine::run(run).await, root)
    }

    /// The finish reasons that mean the step did not do what was asked. Only
    /// where somebody can release a hold: a run with nobody in front of it
    /// must not fail on what is a legitimate ending.
    fn refused(&self, finish: &str) -> Option<Failure> {
        if !self.rt.session.hold_on_error {
            return None;
        }
        Some(Failure::new(match finish {
            "error" => "the model provider ended the step with an error",
            "content-filter" => "the model refused to answer (content filter)",
            "length" => "the model hit its output limit before finishing",
            _ => return None,
        }))
    }

    fn keep(&self, generated: Vec<Value>) {
        let session = &self.rt.session;
        let generated = without_open_calls(messages::one_result_per_call(generated));
        self.rt.agent.store.append_messages(&session.id, &generated);
        self.rt.agent.store.touch(&session.id, None);
        session.messages.borrow_mut().extend(generated);
    }

    /// An attempt that worked: whether the turn is over, and how.
    async fn after(&self, root: &Root<'_>, finish: &str) -> Result<Option<&'static str>, Failure> {
        let session = &self.rt.session;
        /* Stopped for a compaction, not because the model was done: the history
           is whole and written, so the turn goes on against its summary. */
        if root.compact.get() && finish == "tool-calls" {
            if !root.manual.get() {
                self.compactions.set(self.compactions.get() + 1);
            }
            if !self.compact().await? && !root.manual.get() {
                self.compaction_dead.set(true);
            }
            if !session.goal_halt.get() {
                return Ok(None);
            }
        }
        let stop = match finish {
            "length" => "max_tokens",
            "content-filter" => "refusal",
            _ => "end_turn",
        };
        /* A steer can land after the last boundary, while the answer streams.
           It is read in one more step of *this* turn, not left for one that may
           never come. */
        if !root.drain().is_empty() {
            return Ok(None);
        }
        self.account_goal();
        let cap = self.rt.agent.env.goal_max_iterations;
        let continues = || session.goal_active() && !session.goal_halt.get() && stop == "end_turn" && cap > 0;
        // A pause that landed as the run ended is held here.
        if continues() && session.held() && self.goal.runs.get() < cap {
            let gate = session.gate(&self.abort);
            if self.rt.books.meter.during(Wait::Held, gate).await.is_err() {
                return Ok(Some("cancelled"));
            }
        }
        if !continues() {
            return Ok(Some(stop));
        }
        if self.goal.runs.get() >= cap {
            if let Some(goal) = session.goal.borrow_mut().as_mut() {
                goal.status = "limited".into();
                goal.last_reason = Some(format!("stopped after {} iterations in one prompt (DAEDALUS_AGENT_GOAL_MAX_ITERATIONS)", self.goal.runs.get()));
                goal.updated_at = now_ms();
            }
            self.goal.touched.set(true);
            return Ok(Some(stop));
        }
        /* Not the user's words, so no bubble; but it is what the next run's
           history holds. */
        let nudge = session.goal.borrow().as_ref().map(|g| user(g.continuation()));
        if let Some(nudge) = nudge {
            self.rt.agent.store.append_messages(&session.id, std::slice::from_ref(&nudge));
            session.messages.borrow_mut().push(nudge);
        }
        self.begin_goal_run();
        Ok(None)
    }

    /// False when the summarizer failed, which has been said: the turn goes on
    /// with the history it had. A cancel still ends it.
    async fn compact(&self) -> Result<bool, Failure> {
        let work = compaction::compact(&self.rt, &self.abort, true);
        match self.rt.books.meter.during(Wait::Compacting, work).await {
            Ok(()) => Ok(true),
            Err(err) if self.abort.is_cancelled() => Err(err),
            Err(err) => {
                crate::log!("compaction failed: {}", err.text());
                Ok(false)
            }
        }
    }

    /// Only a session's first message names it. The fallback is sent only once
    /// the model has failed to do better: the harness takes a title once.
    fn name(&self, text: &str) {
        let (rt, session) = (&self.rt, &self.rt.session);
        let untitled = session.title.borrow().is_none();
        let naming = untitled && session.messages.borrow().is_empty() && rt.agent.env.auto_title;
        if untitled {
            session.title.replace(text.lines().find(|l| !l.trim().is_empty()).map(|l| clip(l, 80)));
        }
        let say = |emit: &Emitter, title: &str| {
            emit.update(json!({ "sessionUpdate": "session_info_update", "title": title, "updatedAt": iso(now_ms()) }));
        };
        let title = session.title.borrow().clone();
        rt.agent.store.touch(&session.id, title.as_deref());
        if !naming {
            title.iter().for_each(|title| say(&rt.emit, title));
            return;
        }
        let (rt, abort, text) = (rt.clone(), self.abort.clone(), text.to_string());
        tokio::task::spawn_local(async move {
            let better = title::generate(&rt, &text, &abort).await;
            if let Some(better) = &better {
                rt.session.title.replace(Some(better.clone()));
                rt.agent.store.retitle(&rt.session.id, better);
            }
            better.or(title).iter().for_each(|title| say(&rt.emit, title));
        });
    }

    async fn back_off(&self, failure: &Failure, attempt: u32) {
        let session = &self.rt.session;
        let delay = retry_delay(failure, attempt);
        crate::log!("stream retry {attempt}/{MAX_RETRIES} in {}ms: {}", delay.as_millis(), failure.text().trim());
        /* Said before the wait: the wait is the silence it explains. */
        self.retrying.set(true);
        let mut said = json!({
            "sessionId": session.id, "attempt": attempt, "of": MAX_RETRIES, "delayMs": delay.as_millis() as u64,
        });
        describe(failure, &mut said);
        self.rt.agent.peer.notify(RETRY, said);
        self.rt.books.meter.during(Wait::Retrying, session.wait_retry(delay, &self.abort)).await;
        self.clear_retry();
    }

    fn clear_retry(&self) {
        if self.retrying.take() {
            self.rt.agent.peer.notify(RETRY, json!({ "sessionId": self.rt.session.id, "attempt": null }));
        }
    }

    /// Stop here with everything kept, say why, and wait to be let go.
    async fn hold(&self, failure: &Failure) -> Release {
        let session = &self.rt.session;
        crate::log!("turn held: {}", failure.text().trim());
        let mut said = json!({ "sessionId": session.id, "paused": true, "reason": "error" });
        describe(failure, &mut said);
        self.rt.agent.peer.notify(PAUSED, said);
        let release = self.rt.books.meter.during(Wait::Held, session.hold_error(&self.abort)).await;
        self.rt.agent.peer.notify(PAUSED, json!({ "sessionId": session.id, "paused": false }));
        release
    }

    fn begin_goal_run(&self) {
        let mut goal = self.rt.session.goal.borrow_mut();
        let Some(goal) = goal.as_mut().filter(|g| g.active()) else { return };
        goal.iterations += 1;
        goal.updated_at = now_ms();
        self.goal.runs.set(self.goal.runs.get() + 1);
        self.goal.touched.set(true);
        self.goal.mark.set(Some((self.rt.books.meter.total(), Instant::now())));
        self.rt.emit.goal(Some(goal));
    }

    fn account_goal(&self) {
        let Some((tokens, since)) = self.goal.mark.take() else { return };
        if let Some(goal) = self.rt.session.goal.borrow_mut().as_mut() {
            goal.tokens_used += self.rt.books.meter.total().saturating_sub(tokens);
            goal.seconds_used += since.elapsed().as_secs_f64();
            goal.updated_at = now_ms();
        }
    }

    /// However the turn ended, the goal is said as it leaves it.
    fn finish_goal(&self) {
        if self.goal.touched.take() {
            self.account_goal();
            self.rt.emit.goal(self.rt.session.goal.borrow().as_ref());
        }
    }
}

/// The sentence to show, and the provider's own account under it. A headline
/// that was cut carries the whole text below, so the cut hides nothing.
fn describe(failure: &Failure, said: &mut Value) {
    let text = failure.text();
    let text = match text.trim() {
        "" => "the model provider returned an error",
        text => text,
    };
    let (first, rest) = text.split_once('\n').unwrap_or((text, ""));
    let message = clip(first, 200);
    let detail = if message == first { rest.trim() } else { text };
    if !detail.is_empty() {
        said["detail"] = detail.into();
    }
    said["message"] = message.into();
}

/// Whether the same request may be answered in half a minute. Not a spent
/// quota or a dead key, which arrive under the same statuses and are still
/// there after the wait; and not a request the provider calls wrong, whatever
/// status a relay passed that on under.
pub fn retriable(err: &Failure) -> bool {
    static WALL: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"(?i)usage limit|quota|insufficient|billing|unauthori[sz]ed|invalid api key|\[400\]|(?:bad|invalid) request").expect("a pattern")
    });
    static NETWORK: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"(?i)ECONNRESET|EPIPE|ETIMEDOUT|socket hang up|network|fetch failed|terminated").expect("a pattern")
    });
    if err.aborted || err.status == Some(400) || WALL.is_match(&err.message) {
        return false;
    }
    err.name == "AI_InvalidResponseDataError" || err.retryable || NETWORK.is_match(&err.message)
}

/// Doubling from two seconds, no sooner than the provider asks and never
/// longer than a minute because of it.
pub fn retry_delay(err: &Failure, attempt: u32) -> Duration {
    let backoff = 2_000.0 * f64::from(1u32 << (attempt - 1));
    let header = |name: &str| err.headers.get(name).and_then(|v| v.trim().parse::<f64>().ok());
    let asked = header("retry-after-ms").or(header("retry-after").map(|s| s * 1000.0)).filter(|ms| *ms >= 0.0);
    Duration::from_millis(asked.map_or(backoff, |ms| ms.max(backoff).min(60_000.0)) as u64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn a_wall_is_not_retried_and_a_hiccup_is() {
        let api = |status, message: &str| Failure::api(message, status, HashMap::new());
        assert!(retriable(&api(429, "slow down")) && retriable(&api(503, "busy")));
        assert!(!retriable(&api(429, "You exceeded your current quota")));
        assert!(!retriable(&api(400, "nope")) && !retriable(&api(503, "[400] bad model")));
        assert!(!retriable(&api(401, "who")));
        assert!(retriable(&Failure::network("reset")));
        let mut slow = api(429, "x");
        slow.headers.insert("retry-after".into(), "7".into());
        assert_eq!(retry_delay(&slow, 1), Duration::from_secs(7));
        assert_eq!(retry_delay(&slow, 3), Duration::from_secs(8));
        slow.headers.insert("retry-after".into(), "9999".into());
        assert_eq!(retry_delay(&slow, 1), Duration::from_secs(60));
    }

    #[test]
    fn a_cut_headline_keeps_the_whole_text() {
        let told = |text: &str| {
            let mut said = json!({});
            describe(&Failure::new(text), &mut said);
            said
        };
        assert_eq!(told("short\n{json}"), json!({ "detail": "{json}", "message": "short" }));
        assert_eq!(told("short"), json!({ "message": "short" }));
        assert_eq!(told(&"x".repeat(300))["detail"], "x".repeat(300));
    }

    #[test]
    fn a_prompt_is_words_and_media() {
        let (text, media) = read_prompt(&[
            json!({ "type": "text", "text": "look" }),
            json!({ "type": "resource_link", "uri": "file:///a" }),
            json!({ "type": "resource", "resource": { "uri": "u", "text": "body" } }),
            json!({ "type": "image", "mimeType": "image/png", "data": "AA" }),
        ]);
        assert_eq!(text, "look\n@file:///a\n<attached uri=\"u\">\nbody\n</attached>");
        assert_eq!(with_media("x", &media)["content"][1]["mediaType"], "image/png");
        assert_eq!(with_media("x", &[]), user("x"));
    }
}
