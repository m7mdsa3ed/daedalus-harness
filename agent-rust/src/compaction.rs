//! Summarizing a conversation that is running out of window.

use crate::env::AgentEnv;
use crate::error::Failure;
use crate::messages::user;
use crate::provider::{self, Request};
use crate::session::Session;
use crate::tools::Rt;
use crate::turn::{prefix, retry_delay};
use crate::util::uuid;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

/// ACP reports a compaction and has no way to ask for one; this is the way.
pub const METHOD: &str = "_daedalus/session/compact";
pub const CAPABILITY: &str = "daedalus/compact";

const FALLBACK_WINDOW: u64 = 200_000;
const THRESHOLD: f64 = 0.8;
/// A summary is a page or two. Uncapped and pointed at a nearly full window, a
/// summarizer can run away on the request that was meant to shrink it.
const MAX_SUMMARY: u64 = 16_384;
const ATTEMPTS: u32 = 3;

const ASK: &str = "Summarize this conversation so it can continue in a fresh context. Keep: the user's goal and constraints, decisions made, files touched and how, current state of the work, and what remains. Be specific about paths and names. Do not call any tools. Write the summary and nothing else.";

pub struct Window {
    pub size: u64,
    /// What a prompt may fill: the window less the room its answer needs.
    pub usable: f64,
    /// False when nothing knew this model, and the size is a guess.
    pub known: bool,
}

/// Asked per request, because the model is a live setting.
pub fn window_for(env: &AgentEnv, model: &str) -> Window {
    let own = env.model_windows.get(model);
    let size = own.map(|w| w.0).or(env.context_window).unwrap_or(FALLBACK_WINDOW);
    let output = own.map_or(env.max_output_tokens.unwrap_or(0), |w| w.1);
    Window {
        size,
        // A catalog can give an output cap as large as the window itself.
        usable: (size as f64 * 0.5).max(size.saturating_sub(output) as f64),
        known: own.is_some() || env.context_window.is_some(),
    }
}

pub fn needed(session: &Session, env: &AgentEnv) -> bool {
    session.auto_compact.get()
        && session.last_tokens.get() as f64 > THRESHOLD * window_for(env, &session.model.borrow()).usable
}

/// Put a summary in the conversation's place. An error leaves the history as
/// it was; whether that ends anything is the caller's to say.
///
/// The request is the turn's own with one more message, tools and all, so it
/// is answered where the turn is and reads the turn's prefix cache on what is
/// the most expensive request a session makes.
/// `metered` is for one inside a turn: its call is part of the turn's bill.
pub async fn compact(rt: &Rt, abort: &CancellationToken, metered: bool) -> Result<(), Failure> {
    let id = uuid();
    let announce = rt.agent.claims(&["session", "compaction"]);
    let say = |update: Value| {
        if announce {
            rt.emit.update(update);
        }
    };
    say(json!({ "sessionUpdate": "compaction_update", "compactionId": id, "status": "in_progress" }));
    let summarized = summarize(rt, abort, metered, |text| {
        say(json!({
            "sessionUpdate": "compaction_summary_chunk", "compactionId": id, "content": { "type": "text", "text": text },
        }));
    });
    match summarized.await {
        Ok(summary) => {
            let message = user(format!("Summary of the conversation so far (earlier messages were compacted):\n\n{summary}"));
            rt.session.messages.replace(vec![message.clone()]);
            rt.session.last_tokens.set(0);
            rt.agent.store.append_compaction(&rt.session.id);
            rt.agent.store.append_messages(&rt.session.id, &[message]);
            say(json!({ "sessionUpdate": "compaction_update", "compactionId": id, "status": "completed" }));
            Ok(())
        }
        Err(err) => {
            say(json!({
                "sessionUpdate": "compaction_update", "compactionId": id, "status": "failed", "error": err.message,
            }));
            Err(err)
        }
    }
}

async fn summarize(rt: &Rt, abort: &CancellationToken, metered: bool, on_text: impl Fn(&str)) -> Result<String, Failure> {
    let (env, session) = (&rt.agent.env, &rt.session);
    /* An unset small model reads as the one spawned on, so only a different one
       is a choice. Otherwise the session's, which can have changed since. */
    let model = if env.small_model.is_empty() || env.small_model == env.model { session.model() } else { env.small_model.clone() };
    let (tools, _, system) = prefix(rt);
    let mut messages = session.messages.borrow().clone();
    messages.push(user(ASK));
    let request = Request {
        model,
        system: Some(system),
        tools: tools.inert().specs(),
        messages,
        effort: session.effort.get(),
        max_output: Some(env.max_output_tokens.unwrap_or(MAX_SUMMARY).min(MAX_SUMMARY)),
        thread: Some(session.id.clone()),
        ..Request::default()
    };
    rt.books.tracer.begin("compaction", None);
    let mut attempt = 0;
    loop {
        attempt += 1;
        let timed = |call: &provider::Call| {
            if metered {
                rt.books.meter.record(call);
                rt.emit.update(rt.books.tracer.record(call, &request, "compaction", None, &[]));
            }
        };
        let err = match provider::complete(env, &request, abort, &on_text, timed).await {
            Ok((summary, finish)) => {
                /* An empty summary would lose the session, and text that came
                   with a refusal or in front of a call is not a summary. */
                let unfinished = matches!(finish.as_str(), "content-filter" | "error" | "tool-calls");
                if unfinished || summary.trim().is_empty() {
                    return Err(Failure::new(why_empty(&finish)));
                }
                return Ok(summary);
            }
            Err(err) => err,
        };
        if err.aborted || !err.retryable {
            return Err(err);
        }
        if attempt == ATTEMPTS {
            return Err(Failure::new(format!("Failed after {ATTEMPTS} attempts. Last error: {}", err.for_model())));
        }
        tokio::select! {
            () = tokio::time::sleep(retry_delay(&err, attempt)) => {}
            () = abort.cancelled() => return Err(Failure::aborted()),
        }
    }
}

fn why_empty(finish: &str) -> String {
    match finish {
        "content-filter" => "the model refused to summarize this conversation (content filter)".into(),
        "error" => "the model provider ended the summarizer's request with an error".into(),
        "length" => "the summarizer hit its output limit before writing anything".into(),
        "tool-calls" => "the summarizer called a tool instead of writing a summary".into(),
        other => format!("summarizer returned an empty summary (finish reason: {other})"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn the_window_follows_the_model() {
        let env = AgentEnv::read(&HashMap::from([
            ("DAEDALUS_AGENT_MODEL".into(), "a".into()),
            ("DAEDALUS_AGENT_MODEL_WINDOWS".into(), r#"{"a":[1000,200],"b":[100,100]}"#.into()),
        ]));
        assert_eq!(window_for(&env, "a").usable, 800.0);
        assert_eq!(window_for(&env, "b").usable, 50.0);
        assert!(!window_for(&env, "c").known);
        let session = Session::new("s", "/", &env);
        session.last_tokens.set(641);
        assert!(needed(&session, &env));
        session.last_tokens.set(640);
        assert!(!needed(&session, &env));
    }
}
