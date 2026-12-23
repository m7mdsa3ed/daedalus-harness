//! Naming a session from its first message, with the small model, beside the
//! turn and never in front of it.

use crate::messages::user;
use crate::provider::{self, Request};
use crate::tools::Rt;
use crate::util::head;
use tokio_util::sync::CancellationToken;

const SYSTEM: &str = "Write a title for a coding session from the user's first message: 3 to 7 words, sentence case, no quotes, no trailing punctuation. Reply with the title only.";

/// `None` when the model says nothing usable: the first line stands.
pub async fn generate(rt: &Rt, prompt: &str, abort: &CancellationToken) -> Option<String> {
    let env = &rt.agent.env;
    let model = if env.small_model.is_empty() { rt.session.model() } else { env.small_model.clone() };
    let request = Request {
        model,
        system: Some(SYSTEM.into()),
        messages: vec![user(head(prompt, 1_000))],
        max_output: Some(64),
        ..Request::default()
    };
    let timed = |call: &provider::Call| {
        rt.books.meter.record(call);
        rt.emit.update(rt.books.tracer.record(call, &request, "title", None, &[]));
    };
    match provider::complete(env, &request, abort, |_| {}, timed).await {
        Ok((text, _)) => tidy(&text),
        Err(err) => {
            if !err.aborted {
                crate::log!("title generation failed: {err}");
            }
            None
        }
    }
}

fn tidy(text: &str) -> Option<String> {
    let line = text.trim().lines().next()?;
    let title = line.trim_start_matches(['"', '\'', '`']).trim_end_matches(['"', '\'', '`', '.']).trim();
    let words = title.split_whitespace().count();
    (3..=7).contains(&words).then(|| head(title, 80).into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_title_is_three_to_seven_words() {
        assert_eq!(tidy("\"Fix the login bug.\"\nmore").as_deref(), Some("Fix the login bug"));
        assert_eq!(tidy("Fix"), None);
        assert_eq!(tidy("one two three four five six seven eight"), None);
    }
}
