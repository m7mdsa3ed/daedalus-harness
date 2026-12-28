//! The one line of it: what is heard and what is being done, each in the place of the last. What two lines have in
//! common is kept and only the rest is changed, so "Listing tasks" turns into "Listed 4 tasks".

/// How long a step that is done is seen to be.
const HOLD: i64 = 620;

#[derive(Clone, Copy, PartialEq, Debug, Default)]
pub enum By {
    #[default]
    Quiet,
    Heard,
    Think,
    Work,
    Did,
}

/// A step of an answer: the message it is in, and which of its steps.
pub type Which = (String, usize);

pub struct Want {
    pub words: String,
    pub by: By,
    pub step: Option<Which>,
}

#[derive(Default)]
pub struct Line {
    pub words: String,
    /// What it said before, which it is turning from.
    pub old: String,
    pub by: By,
    /// There is a line. Else it is something else's turn.
    pub on: bool,
    /// Counts what it said.
    pub turn: usize,
    pub step: Option<Which>,
    /// The last step that was said to be done.
    told: Option<Which>,
    since: i64,
}

impl Line {
    fn set(&mut self, words: String, by: By, now: i64) {
        if !self.on || words != self.words {
            let was = std::mem::replace(&mut self.words, words);
            self.old = if self.on { was } else { String::new() };
            self.turn += 1;
        }
        (self.by, self.on, self.since) = (by, true, now);
    }

    /// Say this now, or nothing. The last step that is `done` is first said to be, for a moment, unless something
    /// cannot wait: many are done before they were seen to run. Gives in how many milliseconds to ask again.
    pub fn next(&mut self, want: Option<Want>, done: Option<(Which, String)>, hurry: bool, now: i64) -> Option<i64> {
        let fresh = done.filter(|(which, _)| self.told.as_ref() != Some(which));
        if let Some((which, _)) = &fresh {
            self.told = Some(which.clone());
        }
        if !hurry {
            if let Some((_, words)) = fresh.filter(|_| self.on || want.is_some()) {
                self.set(words, By::Did, now);
                return Some(HOLD);
            }
            let left = self.since + HOLD - now;
            if self.on && self.by == By::Did && left > 0 {
                return Some(left);
            }
        }
        match want {
            Some(want) => {
                if !self.on || want.words != self.words || want.by != self.by {
                    self.set(want.words, want.by, now);
                }
                self.step = want.step;
            }
            None => (self.on, self.step) = (false, None),
        }
        None
    }
}

/// Words that are read from the right.
pub fn rtl(words: &str) -> bool {
    words.chars().any(|c| matches!(c, '\u{590}'..='\u{8ff}' | '\u{fb1d}'..='\u{fdff}' | '\u{fe70}'..='\u{fefc}'))
}

/// How many bytes at the beginning and at the end both have. A letter or two in common is chance and not kept, and
/// letters that join are never taken apart.
pub fn kept(old: &str, new: &str) -> (usize, usize) {
    if old.is_empty() || rtl(old) || rtl(new) {
        return (0, 0);
    }
    let same = |(a, b): &(char, char)| a == b;
    let first: Vec<char> = old.chars().zip(new.chars()).take_while(same).map(|p| p.0).collect();
    let start: usize = first.iter().map(|c| c.len_utf8()).sum();
    let last: Vec<char> = old[start..].chars().rev().zip(new[start..].chars().rev()).take_while(same).map(|p| p.0).collect();
    if start != old.len() && first.len() < 3 && last.len() < 5 {
        return (0, 0);
    }
    (start, last.iter().map(|c| c.len_utf8()).sum())
}

/// What is being done, once it was. `count` is how many it found.
pub fn past(doing: &str, count: Option<usize>) -> String {
    let (verb, rest) = doing.split_once(' ').unwrap_or((doing, ""));
    let verb = match verb {
        "Reading" => "Read".into(),
        "Running" => "Ran".into(),
        "Writing" => "Wrote".into(),
        "Querying" => "Queried".into(),
        _ => verb.strip_suffix("ing").map_or_else(|| verb.to_string(), |stem| format!("{stem}ed")),
    };
    match count.filter(|_| verb == "Listed" && !rest.is_empty()) {
        Some(1) => format!("{verb} 1 {}", rest.strip_suffix('s').unwrap_or(rest)),
        Some(n) => format!("{verb} {n} {rest}"),
        None => format!("{verb} {rest}").trim_end().to_string(),
    }
}

/// The words of a question, and what stands under them. The server says what it would do and what to
/// (`Delete a task: "Old login copy"`), which is asked here in one sentence.
pub fn question(title: &str) -> (String, String) {
    let named = title.split_once(": \"").and_then(|(does, rest)| Some((does, rest.rsplit_once('"')?.0)));
    if let Some((verb, kind)) = named.and_then(|(does, _)| does.split_once(' ')) {
        let kind = ["a ", "an ", "the "].iter().find_map(|a| kind.strip_prefix(a)).unwrap_or(kind);
        let name = named.expect("just read").1;
        return (format!("{verb} \"{name}\"?"), format!("This {kind} can't be brought back."));
    }
    // What it was given instead of a name is read under it.
    match title.split_once(" (") {
        Some((does, rest)) => (format!("{does}?"), format!("This can't be undone. {}", rest.trim_end_matches(')'))),
        None => (format!("{title}?"), "This can't be undone.".into()),
    }
}

/// What the two keys of a question say. They name what they do.
pub fn choices(title: &str) -> (String, &'static str) {
    match title.split_whitespace().next().unwrap_or_default() {
        verb @ ("Delete" | "Remove") => (verb.into(), "Keep it"),
        // "Cancel" alone would read as the way out.
        verb @ ("Cancel" | "Set") => (format!("{verb} it"), "Don't"),
        _ => ("Go ahead".into(), "Don't"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn what_two_lines_share_is_kept() {
        let parts = |old: &str, new: &str| {
            let (a, z) = kept(old, new);
            [&new[..a], &new[a..new.len() - z], &new[new.len() - z..]].map(str::to_string)
        };
        assert_eq!(parts("Listing tasks", "Listed 4 tasks"), ["List", "ed 4", " tasks"]);
        assert_eq!(parts("Creating a thread", "Created a thread"), ["Creat", "ed", " a thread"]);
        assert_eq!(parts("What is", "What is left"), ["What is", " left", ""]);
        assert_eq!(parts("Thinking", "Creating a thread"), ["", "Creating a thread", ""]);
        assert_eq!(parts("Thinking", "Creating"), ["", "Creating", ""], "three letters are chance");
        // The same letters are not counted from both ends.
        assert_eq!(parts("aaaa", "aaaaaa"), ["aaaa", "aa", ""]);
        assert_eq!(kept("\u{645}\u{631}\u{62d}\u{628}\u{627}", "\u{645}\u{631}\u{62d}\u{628}"), (0, 0));
        assert_eq!(kept("caf\u{e9} one", "caf\u{e9} two"), (6, 0));
    }

    #[test]
    fn a_step_is_seen_to_be_done_before_the_next() {
        let mut line = Line::default();
        let work = |words: &str, n: usize| Some(Want { words: words.into(), by: By::Work, step: Some(("a".into(), n)) });
        assert_eq!(line.next(work("Listing tasks", 0), None, false, 0), None);
        let done = |words: &str, n: usize| Some((("a".to_string(), n), words.to_string()));
        assert_eq!(line.next(work("Reading tasks", 1), done("Listed 4 tasks", 0), false, 100), Some(620));
        assert_eq!((line.words.as_str(), line.old.as_str(), line.by), ("Listed 4 tasks", "Listing tasks", By::Did));
        assert_eq!(line.next(work("Reading tasks", 1), done("Listed 4 tasks", 0), false, 400), Some(320), "it is said once");
        assert_eq!(line.next(work("Reading tasks", 1), None, false, 720), None);
        assert_eq!((line.words.as_str(), line.turn), ("Reading tasks", 3));
        // A question does not wait for that.
        line.next(None, done("Read tasks", 1), true, 730);
        assert!(!line.on);
        // After something else it begins anew.
        line.next(work("Listing tasks", 2), None, false, 800);
        assert_eq!(line.old, "");
        // One that was over before it was seen to run is still said.
        let think = || Some(Want { words: "Thinking".into(), by: By::Think, step: None });
        line.next(think(), None, false, 900);
        assert_eq!(line.next(think(), done("Created a thread", 3), false, 1_000), Some(620));
        assert_eq!((line.words.as_str(), line.old.as_str()), ("Created a thread", "Thinking"));
    }

    #[test]
    fn a_step_that_is_done_says_so() {
        assert_eq!(past("Listing tasks", Some(4)), "Listed 4 tasks");
        assert_eq!(past("Listing tasks", Some(1)), "Listed 1 task");
        assert_eq!(past("Reading tasks", Some(4)), "Read tasks");
        assert_eq!(["Creating threads", "Running agents probe", "Looking at the screen", "Working"].map(|w| past(w, None)), ["Created threads", "Ran agents probe", "Looked at the screen", "Worked"]);
    }

    #[test]
    fn a_question_names_what_its_keys_do() {
        assert_eq!(question("Delete a task: \"Old \"login\" copy\""), ("Delete \"Old \"login\" copy\"?".into(), "This task can't be brought back.".into()));
        assert_eq!(question("Delete a library row: \"x\" (resource: commands)").1, "This library row can't be brought back.");
        assert_eq!(question("Cancel a signal run (id: 4)"), ("Cancel a signal run?".into(), "This can't be undone. id: 4".into()));
        assert_eq!(choices("Delete a task (key: TASK-1)"), ("Delete".into(), "Keep it"));
        assert_eq!(choices("Cancel a signal run"), ("Cancel it".into(), "Don't"));
        assert_eq!(choices(""), ("Go ahead".into(), "Don't"));
    }
}
