//! Small things every module needs: reading JSON, clipping text, clocks.

use serde_json::{Map, Number, Value};

/// Reads out of a `Value` without a chain of `and_then`s.
pub trait Json {
    fn text(&self, key: &str) -> Option<&str>;
    fn list(&self, key: &str) -> &[Value];
    fn flag(&self, key: &str) -> Option<bool>;
    fn number(&self, key: &str) -> Option<f64>;
    /// The value at a path of object keys.
    fn at(&self, path: &[&str]) -> Option<&Value>;
}

impl Json for Value {
    fn text(&self, key: &str) -> Option<&str> {
        self.get(key)?.as_str()
    }
    fn list(&self, key: &str) -> &[Value] {
        self.get(key).and_then(Value::as_array).map_or(&[], Vec::as_slice)
    }
    fn flag(&self, key: &str) -> Option<bool> {
        self.get(key)?.as_bool()
    }
    fn number(&self, key: &str) -> Option<f64> {
        self.get(key)?.as_f64()
    }
    fn at(&self, path: &[&str]) -> Option<&Value> {
        let mut value = self;
        for key in path {
            value = value.get(key)?;
        }
        (!value.is_null()).then_some(value)
    }
}

/// A number as JavaScript prints it: whole ones without a fraction.
pub fn num(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9e15 {
        Value::from(n as i64)
    } else {
        Number::from_f64(n).map_or(Value::Null, Value::Number)
    }
}

/// Puts `key` in only when there is a value for it.
pub fn put(map: &mut Map<String, Value>, key: &str, value: Option<impl Into<Value>>) {
    if let Some(value) = value {
        map.insert(key.into(), value.into());
    }
}

pub fn chars(text: &str) -> usize {
    text.chars().count()
}

/// The first `n` characters.
pub fn head(text: &str, n: usize) -> &str {
    text.char_indices().nth(n).map_or(text, |(at, _)| &text[..at])
}

/// The last `n` characters.
pub fn tail(text: &str, n: usize) -> &str {
    let count = chars(text);
    if count <= n {
        return text;
    }
    text.char_indices().nth(count - n).map_or("", |(at, _)| &text[at..])
}

/// `text` cut to `n` characters, with an ellipsis when something was cut.
pub fn clip(text: &str, n: usize) -> String {
    let cut = head(text, n);
    if cut.len() == text.len() { text.to_string() } else { format!("{cut}…") }
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub fn iso(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .unwrap_or_default()
        .format("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string()
}

pub fn uuid() -> String {
    uuid::Uuid::new_v4().to_string()
}

pub fn home_dir() -> std::path::PathBuf {
    std::env::var_os("HOME").map_or_else(|| "/".into(), Into::into)
}

/// A line of the log. Stdout belongs to the protocol, or to the answer.
#[macro_export]
macro_rules! log {
    ($($arg:tt)*) => { $crate::util::log_line(&format!($($arg)*)) };
}

type Sink = Box<dyn Fn(&str)>;

thread_local! {
    static LOG_SINK: std::cell::RefCell<Option<Sink>> = const { std::cell::RefCell::new(None) };
}

/// Send this thread's log somewhere other than stderr: a terminal UI owns the
/// screen stderr would write over.
pub fn set_log_sink(sink: impl Fn(&str) + 'static) {
    LOG_SINK.with(|s| *s.borrow_mut() = Some(Box::new(sink)));
}

pub fn log_line(line: &str) {
    LOG_SINK.with(|sink| match &*sink.borrow() {
        Some(sink) => sink(line),
        None => eprintln!("{line}"),
    });
}
