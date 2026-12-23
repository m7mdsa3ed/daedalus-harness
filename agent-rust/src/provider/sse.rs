//! Server-sent events out of a byte stream that breaks anywhere.

#[derive(Default)]
pub struct Decoder {
    buffer: Vec<u8>,
    name: String,
    data: Option<String>,
}

#[derive(Debug, PartialEq)]
pub struct Event {
    pub name: String,
    pub data: String,
}

impl Decoder {
    /// Every event these bytes complete.
    pub fn push(&mut self, bytes: &[u8]) -> Vec<Event> {
        self.buffer.extend_from_slice(bytes);
        let mut events = Vec::new();
        let mut from = 0;
        while let Some(at) = self.buffer[from..].iter().position(|b| *b == b'\n') {
            let line = String::from_utf8_lossy(&self.buffer[from..from + at]).into_owned();
            from += at + 1;
            events.extend(self.line(line.trim_end_matches('\r')));
        }
        self.buffer.drain(..from);
        events
    }

    /// An event the stream ended in the middle of.
    pub fn finish(&mut self) -> Option<Event> {
        let rest = std::mem::take(&mut self.buffer);
        let last = self.line(String::from_utf8_lossy(&rest).trim_end_matches('\r'));
        last.or_else(|| self.line(""))
    }

    fn line(&mut self, line: &str) -> Option<Event> {
        if line.is_empty() {
            let name = std::mem::take(&mut self.name);
            return self.data.take().map(|data| Event { name, data });
        }
        let (field, value) = line.split_once(':').unwrap_or((line, ""));
        let value = value.strip_prefix(' ').unwrap_or(value);
        match (field, &mut self.data) {
            ("event", _) => self.name = value.into(),
            ("data", Some(held)) => {
                held.push('\n');
                held.push_str(value);
            }
            ("data", None) => self.data = Some(value.into()),
            _ => {}
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn events_survive_being_cut_anywhere() {
        let raw = "event: x\r\ndata: {\"a\":\"é\"}\r\n\r\n: note\ndata: one\ndata: two\n\ndata: tail".as_bytes();
        for size in 1..raw.len() {
            let mut decoder = Decoder::default();
            let mut events: Vec<Event> = raw.chunks(size).flat_map(|c| decoder.push(c)).collect();
            events.extend(decoder.finish());
            let got: Vec<_> = events.iter().map(|e| (e.name.as_str(), e.data.as_str())).collect();
            assert_eq!(got, [("x", "{\"a\":\"é\"}"), ("", "one\ntwo"), ("", "tail")]);
        }
    }
}
