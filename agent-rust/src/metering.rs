//! What a turn spent, how fast it was written, and what it waited for.

use crate::provider::Call;
use crate::util::{Json, num};
use serde_json::{Map, Value, json};
use std::cell::{Cell, RefCell};
use std::future::Future;
use std::time::Instant;

/// One response's counters. `input` is the whole prompt, cache included;
/// `None` is a figure nobody gave.
#[derive(Clone, Default, Debug, PartialEq)]
pub struct Usage {
    pub input: Option<u64>,
    pub output: Option<u64>,
    pub cache_read: Option<u64>,
    pub cache_write: Option<u64>,
    pub reasoning: Option<u64>,
}

impl Usage {
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    /* This wire has no standard field for a cache write, and the gateways that
       report one disagree about whether `prompt_tokens` already counts it.
       `prompt_tokens_details.cache_write_tokens` is inside it; a top-level
       `cache_creation_input_tokens`, Anthropic's own name, is beside it,
       unless the gateway says otherwise. Read wrong, the first request of
       every thread is drawn as a few dozen tokens. */
    pub fn from_openai(raw: &Value) -> Self {
        let count = |path: &[&str]| raw.at(path).and_then(Value::as_f64).map(|n| n as u64);
        let details = "prompt_tokens_details";
        let mut input = count(&["prompt_tokens"]).unwrap_or(0);
        let beside = count(&["cache_creation_input_tokens"]);
        let counted_in = raw.at(&[details, "cache_creation_in_prompt"]) == Some(&Value::Bool(true));
        let inside = count(&[details, "cache_write_tokens"])
            .or(count(&[details, "cache_creation_tokens"]))
            .or(beside.filter(|_| counted_in));
        let write = inside.or(beside.filter(|n| *n > 0));
        if inside.is_none() {
            input += write.unwrap_or(0);
        }
        Self {
            input: Some(input),
            output: Some(count(&["completion_tokens"]).unwrap_or(0)),
            cache_read: Some(count(&[details, "cached_tokens"]).unwrap_or(0)),
            cache_write: write,
            reasoning: Some(count(&["completion_tokens_details", "reasoning_tokens"]).unwrap_or(0)),
        }
    }

    pub fn from_anthropic(raw: &Map<String, Value>) -> Self {
        let count = |key: &str| raw.get(key).and_then(Value::as_f64).unwrap_or(0.0) as u64;
        let (read, write) = (count("cache_read_input_tokens"), count("cache_creation_input_tokens"));
        /* With a server-side compaction the top figures leave its own spend
           out; the iterations hold all of it. A fallback's are already whole. */
        let steps = raw.get("iterations").and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
        let fell_back = steps.iter().any(|s| s.text("type") == Some("fallback_message"));
        let own: Vec<&Value> =
            steps.iter().filter(|s| !fell_back && matches!(s.text("type"), Some("compaction" | "message"))).collect();
        let sum = |key: &str| own.iter().filter_map(|s| s.number(key)).sum::<f64>() as u64;
        let (input, output) = if own.is_empty() {
            (count("input_tokens"), count("output_tokens"))
        } else {
            (sum("input_tokens"), sum("output_tokens"))
        };
        let thinking = raw.get("output_tokens_details").and_then(|d| d.number("thinking_tokens"));
        Self {
            input: Some(input + read + write),
            output: Some(output),
            cache_read: Some(read),
            cache_write: Some(write),
            reasoning: thinking.map(|n| n as u64),
        }
    }

    pub fn total(&self) -> u64 {
        self.input.unwrap_or(0) + self.output.unwrap_or(0)
    }

    /// The part of the prompt that was read fresh.
    pub fn fresh(&self) -> u64 {
        self.input.unwrap_or(0).saturating_sub(self.cache_read.unwrap_or(0) + self.cache_write.unwrap_or(0))
    }

    pub fn add(&mut self, other: &Self) {
        let sum = |a: &mut Option<u64>, b: Option<u64>| {
            if let Some(b) = b {
                *a = Some(a.unwrap_or(0) + b);
            }
        };
        sum(&mut self.input, other.input);
        sum(&mut self.output, other.output);
        sum(&mut self.cache_read, other.cache_read);
        sum(&mut self.cache_write, other.cache_write);
        sum(&mut self.reasoning, other.reasoning);
    }

    /// `acp.Usage`, whose `inputTokens` leaves the cached part out: a client
    /// adds the cache figures back to draw the prompt.
    pub fn to_acp(&self) -> Value {
        json!({
            "totalTokens": self.total(),
            "inputTokens": self.fresh(),
            "outputTokens": self.output.unwrap_or(0),
            "thoughtTokens": self.reasoning,
            "cachedReadTokens": self.cache_read,
            "cachedWriteTokens": self.cache_write,
        })
    }
}

/// Tokens written and the time they took to write.
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Generation {
    pub tokens: u64,
    pub decode_ms: f64,
}

/// How long one call's model wrote for, or `None` when that cannot be told: an
/// answer that came as one chunk has no writing to time, and one that came in a
/// burst after a long silence was held back somewhere, so its burst times the
/// network. Thinking that was billed and never shown came before the first
/// chunk, and is left out of both sides.
pub fn generation(call: &Call) -> Option<Generation> {
    let first = call.first_output_ms.filter(|_| call.outputs > 1)?;
    let decode_ms = call.response_ms - first;
    if decode_ms <= 0.0 || decode_ms * 10.0 < first {
        return None;
    }
    let shown = call.content.iter().any(|p| p.text("type") == Some("reasoning"));
    let hidden = if shown { 0 } else { call.usage.reasoning.unwrap_or(0) };
    let tokens = call.usage.output.unwrap_or(0).saturating_sub(hidden);
    (tokens > 0).then_some(Generation { tokens, decode_ms: decode_ms.round() })
}

/// What a turn can be waiting for between two model requests, by name.
#[derive(Clone, Copy)]
pub enum Wait {
    Held,
    Compacting,
    Retrying,
}

const WAITS: [&str; 3] = ["heldMs", "compactMs", "retryMs"];

/// A turn's running tally.
#[derive(Default)]
pub struct Meter {
    usage: RefCell<Option<Usage>>,
    generation: Cell<Option<Generation>>,
    /// When each of the turn's own requests was in flight.
    spans: RefCell<Vec<(f64, f64)>>,
    waits: Cell<[f64; 3]>,
    taken: Cell<[f64; 3]>,
}

thread_local! {
    static EPOCH: Instant = Instant::now();
}

fn clock_ms() -> f64 {
    EPOCH.with(|e| e.elapsed().as_secs_f64() * 1000.0)
}

impl Meter {
    pub fn record(&self, call: &Call) {
        self.usage.borrow_mut().get_or_insert_default().add(&call.usage);
        if let Some(g) = generation(call) {
            let so_far = self.generation.get().unwrap_or(Generation { tokens: 0, decode_ms: 0.0 });
            self.generation.set(Some(Generation {
                tokens: so_far.tokens + g.tokens,
                decode_ms: so_far.decode_ms + g.decode_ms,
            }));
        }
    }

    /// Place one of the turn's own requests on the clock. A subagent's runs
    /// inside a tool call, and would hide the wait that call made.
    pub fn span(&self, call: &Call) {
        let end = clock_ms();
        self.spans.borrow_mut().push((end - call.response_ms, end));
    }

    pub fn total(&self) -> u64 {
        self.usage.borrow().as_ref().map_or(0, Usage::total)
    }

    pub fn usage(&self) -> Option<Value> {
        self.usage.borrow().as_ref().map(Usage::to_acp)
    }

    /// Run `work` and book its time. Before the first answer there is no
    /// "between requests" for it to be in.
    pub async fn during<T>(&self, wait: Wait, work: impl Future<Output = T>) -> T {
        let counts = !self.spans.borrow().is_empty();
        let started = clock_ms();
        let done = work.await;
        if counts {
            let mut waits = self.waits.get();
            waits[wait as usize] += clock_ms() - started;
            self.waits.set(waits);
        }
        done
    }

    /// What was booked since the last request.
    pub fn take_waits(&self) -> Map<String, Value> {
        let (waits, taken) = (self.waits.get(), self.taken.replace(self.waits.get()));
        let mut out = Map::new();
        for (i, name) in WAITS.iter().enumerate() {
            let ms = (waits[i] - taken[i]).round();
            if ms > 0.0 {
                out.insert((*name).into(), num(ms));
            }
        }
        out
    }

    /// The time between the first request and the last that none was in flight.
    fn idle(&self) -> Option<Value> {
        let mut spans = self.spans.borrow().clone();
        if spans.len() < 2 {
            return None;
        }
        spans.sort_by(|a, b| a.0.total_cmp(&b.0));
        let (mut busy, (mut from, mut to)) = (0.0, spans[0]);
        for &(start, end) in &spans[1..] {
            if start > to {
                busy += to - from;
                (from, to) = (start, end);
            } else {
                to = to.max(end);
            }
        }
        busy += to - from;
        let total = (to - spans[0].0 - busy).round();
        if total <= 0.0 {
            return None;
        }
        let mut out = json!({ "totalMs": num(total) });
        for (i, name) in WAITS.iter().enumerate() {
            let ms = self.waits.get()[i].round().min(total);
            if ms > 0.0 {
                out[*name] = num(ms);
            }
        }
        Some(out)
    }

    /// Speed and waits, or `None` with nothing to say of either.
    pub fn reading(&self) -> Option<Value> {
        let idle = self.idle();
        let generation = self.generation.get();
        if generation.is_none() && idle.is_none() {
            return None;
        }
        let mut out = json!({
            "outputTokens": generation.map_or(0, |g| g.tokens),
            "decodeMs": num(generation.map_or(0.0, |g| g.decode_ms)),
        });
        if let Some(idle) = idle {
            out["waits"] = idle;
        }
        Some(out)
    }

    /// Always said, null included: "measured and found nothing" keeps the
    /// harness from timing the same burst itself.
    pub fn meta(&self) -> Value {
        json!({ "daedalus": { "generation": self.reading() } })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::Request;

    #[test]
    fn a_cache_write_is_counted_once_wherever_it_is_said() {
        let beside = Usage::from_openai(&json!({ "prompt_tokens": 11, "completion_tokens": 5, "cache_creation_input_tokens": 100 }));
        assert_eq!((beside.input, beside.cache_write, beside.fresh()), (Some(111), Some(100), 11));
        let inside = Usage::from_openai(&json!({
            "prompt_tokens": 111, "prompt_tokens_details": { "cached_tokens": 1, "cache_write_tokens": 100 },
        }));
        assert_eq!((inside.input, inside.fresh()), (Some(111), 10));
        let said = Usage::from_openai(&json!({
            "prompt_tokens": 111, "cache_creation_input_tokens": 100, "prompt_tokens_details": { "cache_creation_in_prompt": true },
        }));
        assert_eq!(said.input, Some(111));
        let anthropic = json!({ "input_tokens": 5, "cache_read_input_tokens": 90, "output_tokens": 7 });
        let usage = Usage::from_anthropic(anthropic.as_object().unwrap());
        assert_eq!((usage.input, usage.fresh(), usage.total()), (Some(95), 5, 102));
    }

    #[test]
    fn a_burst_after_a_silence_has_no_speed() {
        let mut call = Call::start(&Request::default());
        call.usage.output = Some(600);
        (call.outputs, call.first_output_ms, call.response_ms) = (60, Some(6000.0), 6060.0);
        assert_eq!(generation(&call), None);
        call.response_ms = 12_000.0;
        assert_eq!(generation(&call), Some(Generation { tokens: 600, decode_ms: 6000.0 }));
        call.usage.reasoning = Some(500);
        assert_eq!(generation(&call).map(|g| g.tokens), Some(100));
        call.outputs = 1;
        assert_eq!(generation(&call), None);
    }

    #[test]
    fn overlapping_requests_are_not_waited_for_twice() {
        let meter = Meter::default();
        *meter.spans.borrow_mut() = vec![(0.0, 100.0), (50.0, 120.0), (200.0, 300.0)];
        assert_eq!(meter.reading().unwrap()["waits"]["totalMs"], 80);
    }
}
