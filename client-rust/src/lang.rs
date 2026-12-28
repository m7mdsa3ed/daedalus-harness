//! openui-lang: the small declarative language an answer draws with. Text in, a tree of plain
//! values out. A component is an object whose "$" is its name and whose props carry theirs.
//!
//! It is read while it is still being written, so nothing here fails: a line that makes no sense is
//! left out, and a bracket nobody closed closes at the end.

use serde_json::{Map, Value, json};
use std::collections::HashMap;

#[derive(Clone, Debug, PartialEq)]
enum Tok {
    Ident(String),
    Var(String),
    At(String),
    Num(f64),
    Str(String),
    Op(&'static str),
}

#[derive(Clone, Debug)]
enum Expr {
    Lit(Value),
    Ref(String),
    Var(String),
    Arr(Vec<Expr>),
    Obj(Vec<(String, Expr)>),
    Call(String, Vec<(Option<String>, Expr)>),
    Fn(String, Vec<Expr>),
    Bin(&'static str, Box<Expr>, Box<Expr>),
    Not(Box<Expr>),
    Neg(Box<Expr>),
    If(Box<Expr>, Box<Expr>, Box<Expr>),
    Dot(Box<Expr>, String),
    At(Box<Expr>, Box<Expr>),
}

/// Each component's props in the order its signature prints them.
pub const PROPS: &[(&str, &[&str])] = &[
    ("Stack", &["children", "direction", "gap", "align"]),
    ("Grid", &["children", "columns", "gap", "split", "min", "phone"]),
    ("Card", &["title", "subtitle", "children", "tone", "footer", "span"]),
    ("Divider", &[]),
    ("Tabs", &["tabs"]),
    ("Accordion", &["items"]),
    ("Heading", &["text", "level", "align"]),
    ("Text", &["text", "size", "tone", "align"]),
    ("Markdown", &["text"]),
    ("Table", &["columns", "rows", "header", "tone", "tones", "verdicts"]),
    ("List", &["items", "numbered"]),
    ("Badges", &["items", "avatars", "max", "caption"]),
    ("Callout", &["text", "tone", "title", "lead"]),
    ("Button", &["label", "action", "variant"]),
    ("Form", &["name", "submit", "children"]),
    ("FormControl", &["label", "children", "hint"]),
    ("Input", &["name", "placeholder", "type", "rules", "value"]),
    ("Textarea", &["name", "placeholder", "rules", "value"]),
    ("Select", &["name", "items", "placeholder", "rules", "value"]),
    ("SelectItem", &["value", "label"]),
    ("Checkbox", &["name", "label", "value"]),
    ("Switch", &["name", "label", "value"]),
    ("RadioGroup", &["name", "items", "rules", "value"]),
    ("Slider", &["name", "min", "max", "step", "value"]),
    ("DatePicker", &["name", "mode", "placeholder", "rules", "value"]),
    ("Rank", &["name", "items", "value"]),
    ("EditableTable", &["name", "columns", "rows", "options"]),
    ("Code", &["text", "language", "title"]),
    ("Flowchart", &["nodes", "edges", "direction", "caption"]),
    ("Sequence", &["actors", "messages"]),
    ("Stat", &["label", "value", "hint", "delta", "values"]),
    ("Chart", &["kind", "labels", "series", "height", "stacked", "title"]),
    ("Progress", &["label", "value", "min", "max", "unit", "tone", "hint", "dial"]),
    ("Image", &["src", "alt", "caption", "images"]),
];

/// Names no longer taught that stored answers still use, with the signatures they had. `retired`
/// turns a call of one into the components above, so nothing that draws has to know them.
const RETIRED: &[(&str, &[&str])] = &[
    ("Checks", &["items", "title"]),
    ("Plan", &["title", "steps", "goal"]),
    ("Steps", &["title", "steps"]),
    ("Findings", &["items", "title"]),
    ("Rows", &["items"]),
    ("Timeline", &["items"]),
    ("Stepper", &["stages", "current"]),
    ("Compare", &["options"]),
    ("KeyValue", &["items"]),
    ("Glossary", &["items"]),
    ("Section", &["title", "text"]),
    ("Verdict", &["headline", "tone", "text", "facts"]),
    ("EmptyState", &["text"]),
    ("Panel", &["children", "title", "tone", "footer", "span"]),
    ("Details", &["summary", "children", "open"]),
    ("StatRow", &["stats"]),
    ("Row", &["children", "align", "gap"]),
    ("Spacer", &["size"]),
    ("Diff", &["before", "after", "path"]),
    ("Breakdown", &["items", "title"]),
];

fn lex(text: &str) -> Vec<Tok> {
    const OPS: &[&str] = &["==", "!=", ">=", "<=", "&&", "||", "=", ">", "<", "+", "-", "*", "/", "%", "!", "?", ":", ",", ".", "(", ")", "[", "]", "{", "}"];
    let chars: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    let word = |mut i: usize| {
        let start = i;
        while i < chars.len() && (chars[i].is_alphanumeric() || chars[i] == '_') {
            i += 1;
        }
        (chars[start..i].iter().collect::<String>(), i)
    };
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() {
            i += 1;
        } else if c == '"' || c == '\'' {
            let mut s = String::new();
            i += 1;
            while i < chars.len() && chars[i] != c {
                if chars[i] == '\\' && i + 1 < chars.len() {
                    i += 1;
                    match chars[i] {
                        'n' => s.push('\n'),
                        't' => s.push('\t'),
                        'r' => {}
                        'u' => {
                            let hex: String = chars[i + 1..].iter().take(4).collect();
                            if let Some(ch) = u32::from_str_radix(&hex, 16).ok().and_then(char::from_u32) {
                                s.push(ch);
                                i += 4;
                            }
                        }
                        other => s.push(other),
                    }
                } else {
                    s.push(chars[i]);
                }
                i += 1;
            }
            i += 1;
            out.push(Tok::Str(s));
        } else if c.is_ascii_digit() {
            let start = i;
            while i < chars.len() && (chars[i].is_ascii_digit() || (chars[i] == '.' && chars.get(i + 1).is_some_and(char::is_ascii_digit))) {
                i += 1;
            }
            if i < chars.len() && matches!(chars[i], 'e' | 'E') && chars.get(i + 1).is_some_and(|c| c.is_ascii_digit() || matches!(c, '+' | '-')) {
                i += 2;
                while i < chars.len() && chars[i].is_ascii_digit() {
                    i += 1;
                }
            }
            out.push(Tok::Num(chars[start..i].iter().collect::<String>().parse().unwrap_or(0.)));
        } else if c == '$' || c == '@' {
            let (name, next) = word(i + 1);
            out.push(if c == '$' { Tok::Var(name) } else { Tok::At(name) });
            i = next;
        } else if c.is_alphabetic() || c == '_' {
            let (name, next) = word(i);
            out.push(Tok::Ident(name));
            i = next;
        } else {
            let two: String = chars[i..].iter().take(2).collect();
            match OPS.iter().find(|op| two.starts_with(**op)) {
                Some(op) => {
                    out.push(Tok::Op(op));
                    i += op.len();
                }
                None => i += 1,
            }
        }
    }
    out
}

struct Parser<'a> {
    toks: &'a [Tok],
    at: usize,
}

impl Parser<'_> {
    fn peek(&self) -> Option<&Tok> {
        self.toks.get(self.at)
    }
    fn is(&self, op: &str) -> bool {
        matches!(self.peek(), Some(Tok::Op(o)) if *o == op)
    }
    fn eat(&mut self, op: &str) -> bool {
        let yes = self.is(op);
        self.at += yes as usize;
        yes
    }

    fn expr(&mut self) -> Option<Expr> {
        let test = self.binary(0)?;
        if !self.eat("?") {
            return Some(test);
        }
        let yes = self.expr()?;
        self.eat(":");
        let no = self.expr().unwrap_or(Expr::Lit(Value::Null));
        Some(Expr::If(Box::new(test), Box::new(yes), Box::new(no)))
    }

    fn binary(&mut self, level: usize) -> Option<Expr> {
        const LEVELS: &[&[&str]] = &[&["||"], &["&&"], &["==", "!="], &[">=", "<=", ">", "<"], &["+", "-"], &["*", "/", "%"]];
        let Some(ops) = LEVELS.get(level) else { return self.unary() };
        let mut left = self.binary(level + 1)?;
        while let Some(op) = ops.iter().find(|op| self.is(op)) {
            self.at += 1;
            let Some(right) = self.binary(level + 1) else { break };
            left = Expr::Bin(op, Box::new(left), Box::new(right));
        }
        Some(left)
    }

    fn unary(&mut self) -> Option<Expr> {
        if self.eat("!") {
            return Some(Expr::Not(Box::new(self.unary()?)));
        }
        if self.eat("-") {
            return Some(Expr::Neg(Box::new(self.unary()?)));
        }
        let mut value = self.primary()?;
        loop {
            if self.eat(".") {
                let Some(Tok::Ident(name)) = self.peek().cloned() else { break };
                self.at += 1;
                value = Expr::Dot(Box::new(value), name);
            } else if self.eat("[") {
                let Some(index) = self.expr() else { break };
                self.eat("]");
                value = Expr::At(Box::new(value), Box::new(index));
            } else {
                break;
            }
        }
        Some(value)
    }

    /// Items up to the closer, or to the end of what has been written.
    fn list<T>(&mut self, close: &str, mut item: impl FnMut(&mut Self) -> Option<T>) -> Vec<T> {
        let mut out = Vec::new();
        while self.peek().is_some() && !self.eat(close) {
            let before = self.at;
            out.extend(item(self));
            if !self.eat(",") && !self.is(close) && self.at == before {
                self.at += 1;
            }
        }
        out
    }

    fn primary(&mut self) -> Option<Expr> {
        let tok = self.peek()?.clone();
        self.at += 1;
        Some(match tok {
            Tok::Str(s) => Expr::Lit(json!(s)),
            Tok::Num(n) => Expr::Lit(number(n)),
            Tok::Var(name) => Expr::Var(name),
            Tok::At(name) => {
                let args = if self.eat("(") { self.list(")", Self::expr) } else { Vec::new() };
                Expr::Fn(name, args)
            }
            Tok::Ident(name) => match name.as_str() {
                "true" => Expr::Lit(json!(true)),
                "false" => Expr::Lit(json!(false)),
                "null" => Expr::Lit(Value::Null),
                "Action" if self.is("(") => {
                    self.at += 1;
                    Expr::Fn(name, self.list(")", Self::expr))
                }
                _ if self.eat("(") => {
                    let args = self.list(")", |p| {
                        // The language is positional, and a model writes `name=` anyway.
                        let named = match (p.toks.get(p.at), p.toks.get(p.at + 1)) {
                            (Some(Tok::Ident(n)), Some(Tok::Op("=" | ":"))) => Some(n.clone()),
                            _ => None,
                        };
                        p.at += if named.is_some() { 2 } else { 0 };
                        Some((named, p.expr()?))
                    });
                    Expr::Call(name, args)
                }
                _ => Expr::Ref(name),
            },
            Tok::Op("(") => {
                let inner = self.expr()?;
                self.eat(")");
                inner
            }
            Tok::Op("[") => Expr::Arr(self.list("]", Self::expr)),
            Tok::Op("{") => Expr::Obj(self.list("}", |p| {
                let key = match p.peek()?.clone() {
                    Tok::Ident(k) | Tok::Str(k) => k,
                    Tok::Num(n) => number(n).to_string(),
                    _ => return None,
                };
                p.at += 1;
                p.eat(":");
                Some((key, p.expr()?))
            })),
            Tok::Op(_) => {
                self.at -= 1;
                return None;
            }
        })
    }
}

fn number(n: f64) -> Value {
    if n.fract() == 0. && n.abs() < 9e15 { json!(n as i64) } else { json!(n) }
}

pub fn num(value: &Value) -> Option<f64> {
    value.as_f64().or_else(|| value.as_str().and_then(|s| s.trim().parse().ok()))
}

/// A value as the words a reader sees.
pub fn words(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Number(n) => match n.as_f64() {
            Some(f) if f.fract() != 0. => format!("{f:.4}").trim_end_matches('0').trim_end_matches('.').to_string(),
            Some(f) if f.abs() < 9e15 => format!("{}", f as i64),
            _ => n.to_string(),
        },
        Value::Array(list) => list.iter().map(words).collect::<Vec<_>>().join(", "),
        other => other.to_string(),
    }
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn compare(a: &Value, b: &Value) -> std::cmp::Ordering {
    match (num(a), num(b)) {
        (Some(a), Some(b)) => a.partial_cmp(&b).unwrap_or(std::cmp::Ordering::Equal),
        _ => words(a).cmp(&words(b)),
    }
}

fn same(a: &Value, b: &Value) -> bool {
    a == b || (!a.is_null() && !b.is_null() && num(a).is_some() && num(a) == num(b))
}

fn field(value: &Value, name: &str) -> Value {
    match value {
        Value::Array(list) if name == "length" => json!(list.len()),
        Value::Array(list) => list.iter().map(|v| field(v, name)).collect(),
        other => other[name].clone(),
    }
}

/// An object of the props that say something.
fn object<const N: usize>(props: [(&str, Value); N]) -> Value {
    props.into_iter().filter(|(_, v)| !v.is_null()).collect()
}

fn node<const N: usize>(name: &str, props: [(&str, Value); N]) -> Value {
    let mut out = object(props);
    out["$"] = json!(name);
    out
}

/// The parts that say something as one run of words, or nothing when none does.
fn joined(parts: &[String], between: &str) -> Value {
    let parts: Vec<&str> = parts.iter().map(String::as_str).filter(|p| !p.is_empty()).collect();
    if parts.is_empty() { Value::Null } else { json!(parts.join(between)) }
}

/// `Pros: a; b`, or nothing when the list is empty.
fn labelled(label: &str, list: &Value) -> String {
    let list: Vec<String> = list.as_array().into_iter().flatten().map(words).collect();
    if list.is_empty() { String::new() } else { format!("{label}: {}", list.join("; ")) }
}

/// A call of a retired component, its props already named, as the components that took its place.
fn retired(name: &str, p: &Value) -> Value {
    let prop = |key: &str| p[key].clone();
    let filled = |key: &str| Some(prop(key)).filter(|v| !words(v).is_empty()).unwrap_or_default();
    // A row still being written may have no words yet.
    let list = |key: &str, line: &dyn Fn(usize, &Value) -> Value| {
        let lines: Vec<Value> = p[key].as_array().into_iter().flatten().enumerate().map(|(n, item)| line(n, item)).filter(|l| !words(&l["text"]).is_empty()).collect();
        node("List", [("items", Value::Array(lines))])
    };
    let framed = |subtitle: Value, body: Value| node("Card", [("title", filled("title")), ("subtitle", subtitle), ("children", Value::Array(vec![body]))]);
    match name {
        "Checks" => framed(Value::Null, list("items", &|_, i| object([("text", i["name"].clone()), ("state", i["state"].clone()), ("meta", i["detail"].clone())]))),
        "Plan" => framed(filled("goal"), list("steps", &|_, i| object([("text", i["text"].clone()), ("state", i["status"].clone()), ("meta", i["note"].clone())]))),
        "Steps" => {
            let mut steps = list("steps", &|_, i| object([("text", i["title"].clone()), ("meta", i["text"].clone()), ("code", i["code"].clone()), ("language", i["language"].clone())]));
            steps["numbered"] = json!(true);
            framed(Value::Null, steps)
        }
        "Findings" => framed(
            Value::Null,
            list("items", &|_, i| {
                let tone = match words(&i["severity"]).to_lowercase().as_str() {
                    "critical" | "high" => json!("error"),
                    "medium" => json!("warn"),
                    "low" => json!("info"),
                    "info" => json!("neutral"),
                    _ => Value::Null,
                };
                let fix = Some(words(&i["fix"])).filter(|f| !f.is_empty()).map_or(String::new(), |f| format!("Fix: {f}"));
                object([("text", i["title"].clone()), ("state", i["severity"].clone()), ("tone", tone), ("meta", joined(&[words(&i["location"]), words(&i["text"]), fix], " - "))])
            }),
        ),
        "Rows" => list("items", &|_, i| object([("text", i["title"].clone()), ("state", i["status"].clone()), ("tone", i["tone"].clone()), ("meta", joined(&[words(&i["meta"]), words(&i["text"])], " - ")), ("href", i["href"].clone())])),
        "Timeline" => list("items", &|_, i| object([("text", i["title"].clone()), ("state", i["status"].clone()), ("meta", joined(&[words(&i["time"]), words(&i["text"])], " - "))])),
        "Stepper" => {
            // Stages are counted from one.
            let at = num(&p["current"]).unwrap_or(0.).round();
            list("stages", &|n, stage| {
                let n = (n + 1) as f64;
                object([("text", stage.clone()), ("state", json!(if n < at { "done" } else if n == at { "active" } else { "pending" }))])
            })
        }
        "Compare" => list("options", &|_, i| object([("text", i["name"].clone()), ("state", i["verdict"].clone()), ("meta", joined(&[labelled("Pros", &i["pros"]), labelled("Cons", &i["cons"])], " - "))])),
        "KeyValue" => list("items", &|_, i| object([("text", i["key"].clone()), ("meta", i["value"].clone())])),
        "Glossary" => list("items", &|_, i| object([("text", i["term"].clone()), ("meta", i["definition"].clone())])),
        "Section" => {
            let mut children = vec![node("Heading", [("text", prop("title")), ("level", json!(2))])];
            children.extend(Some(filled("text")).filter(|t| !t.is_null()).map(|t| node("Text", [("text", t)])));
            node("Stack", [("children", Value::Array(children))])
        }
        "Verdict" => {
            let mut said = vec![words(&p["text"])];
            said.extend(p["facts"].as_array().into_iter().flatten().map(words));
            node("Callout", [("title", prop("headline")), ("tone", prop("tone")), ("lead", json!(true)), ("text", joined(&said, " \u{b7} "))])
        }
        "EmptyState" => node("Callout", [("text", prop("text")), ("tone", json!("neutral"))]),
        "Panel" => node("Card", [("title", filled("title")), ("children", prop("children")), ("tone", prop("tone")), ("footer", prop("footer")), ("span", prop("span"))]),
        "Details" => node("Accordion", [("items", Value::Array(vec![object([("title", prop("summary")), ("children", prop("children")), ("open", prop("open"))])]))]),
        "StatRow" => {
            let count = p["stats"].as_array().map_or(0, Vec::len);
            node("Grid", [("children", prop("stats")), ("columns", json!(count.clamp(1, 4))), ("phone", json!(2))])
        }
        "Row" => node("Stack", [("children", prop("children")), ("direction", json!("row")), ("align", prop("align")), ("gap", prop("gap"))]),
        "Diff" => {
            let signed = |key: &str, sign: &str| words(&p[key]).split('\n').map(|line| format!("{sign}{line}")).collect::<Vec<_>>().join("\n");
            let mut text = format!("{}\n{}", signed("before", "-"), signed("after", "+"));
            // Text that holds a hunk's header is read as a patch, which draws nothing before its first one.
            if text.contains("@@ -") {
                text.insert_str(0, "@@ -1 +1 @@\n");
            }
            node("Code", [("text", json!(text)), ("language", json!("diff")), ("title", prop("path"))])
        }
        "Breakdown" => {
            let column = |key: &str| Value::Array(p["items"].as_array().into_iter().flatten().map(|i| i[key].clone()).collect());
            let name = if p["title"].is_null() { json!("Value") } else { prop("title") };
            node("Chart", [("kind", json!("bar")), ("labels", column("label")), ("series", json!([{"name": name, "values": column("value")}])), ("title", prop("title"))])
        }
        // A Spacer draws nothing.
        _ => Value::Null,
    }
}

#[derive(Clone, Debug, Default)]
pub struct Program {
    statements: HashMap<String, Expr>,
    /// `$name = value`, evaluated once: what a variable starts as.
    pub defaults: HashMap<String, Value>,
}

impl Program {
    pub fn parse(text: &str) -> Self {
        let toks = lex(text);
        // A statement starts wherever a name is followed by a lone `=` outside every bracket.
        let mut depth = 0i32;
        let mut starts = Vec::new();
        for (n, tok) in toks.iter().enumerate() {
            match tok {
                Tok::Op("(" | "[" | "{") => depth += 1,
                Tok::Op(")" | "]" | "}") => depth = (depth - 1).max(0),
                Tok::Ident(_) | Tok::Var(_) if depth == 0 && toks.get(n + 1) == Some(&Tok::Op("=")) => starts.push(n),
                _ => {}
            }
        }
        let mut program = Self::default();
        let mut vars = Vec::new();
        for (n, start) in starts.iter().enumerate() {
            let end = starts.get(n + 1).copied().unwrap_or(toks.len());
            let mut parser = Parser { toks: &toks[start + 2..end], at: 0 };
            let Some(expr) = parser.expr() else { continue };
            match &toks[*start] {
                Tok::Ident(name) => {
                    program.statements.insert(name.clone(), expr);
                }
                Tok::Var(name) => vars.push((name.clone(), expr)),
                _ => {}
            }
        }
        for (name, expr) in vars {
            let value = Eval { program: &program, vars: &program.defaults.clone(), locals: Vec::new(), depth: 0 }.eval(&expr);
            program.defaults.insert(name, value);
        }
        program
    }

    /// The tree under `root` with the variables as they stand. Nothing when there is no root yet.
    pub fn root(&self, vars: &HashMap<String, Value>) -> Option<Value> {
        let root = self.statements.get("root")?;
        Some(Eval { program: self, vars, locals: Vec::new(), depth: 0 }.eval(root)).filter(|v| !v.is_null())
    }
}

struct Eval<'a> {
    program: &'a Program,
    vars: &'a HashMap<String, Value>,
    locals: Vec<(String, Value)>,
    depth: usize,
}

impl Eval<'_> {
    fn eval(&mut self, expr: &Expr) -> Value {
        // Two statements that name each other would never end.
        if self.depth > 64 {
            return Value::Null;
        }
        self.depth += 1;
        let value = self.step(expr);
        self.depth -= 1;
        value
    }

    fn step(&mut self, expr: &Expr) -> Value {
        match expr {
            Expr::Lit(v) => v.clone(),
            Expr::Var(name) => self.vars.get(name).or(self.program.defaults.get(name)).cloned().unwrap_or(Value::Null),
            Expr::Ref(name) => match self.locals.iter().rev().find(|(n, _)| n == name) {
                Some((_, value)) => value.clone(),
                None => self.program.statements.get(name).map_or(Value::Null, |e| self.eval(e)),
            },
            Expr::Arr(items) => items.iter().map(|e| self.eval(e)).filter(|v| !v.is_null()).collect(),
            Expr::Obj(pairs) => Value::Object(pairs.iter().map(|(k, e)| (k.clone(), self.eval(e))).collect()),
            Expr::Not(e) => json!(!truthy(&self.eval(e))),
            Expr::Neg(e) => num(&self.eval(e)).map_or(Value::Null, |n| number(-n)),
            Expr::If(test, yes, no) => {
                let pick = if truthy(&self.eval(test)) { yes } else { no };
                self.eval(pick)
            }
            Expr::Dot(of, name) => field(&self.eval(of), name),
            Expr::At(of, index) => {
                let (of, index) = (self.eval(of), self.eval(index));
                match index.as_u64() {
                    Some(n) => of[n as usize].clone(),
                    None => field(&of, &words(&index)),
                }
            }
            Expr::Bin(op, a, b) => self.binary(op, a, b),
            Expr::Call(name, args) => self.component(name, args),
            Expr::Fn(name, args) => self.builtin(name, args),
        }
    }

    fn binary(&mut self, op: &str, a: &Expr, b: &Expr) -> Value {
        let left = self.eval(a);
        match op {
            "&&" => return if truthy(&left) { self.eval(b) } else { left },
            "||" => return if truthy(&left) { left } else { self.eval(b) },
            _ => {}
        }
        let right = self.eval(b);
        let math = |f: fn(f64, f64) -> f64| match (num(&left), num(&right)) {
            (Some(a), Some(b)) => Some(f(a, b)).filter(|n| n.is_finite()).map_or(Value::Null, number),
            _ => Value::Null,
        };
        match op {
            "+" if left.is_string() || right.is_string() => json!(words(&left) + &words(&right)),
            "+" => math(|a, b| a + b),
            "-" => math(|a, b| a - b),
            "*" => math(|a, b| a * b),
            "/" => math(|a, b| a / b),
            "%" => math(|a, b| a % b),
            "==" => json!(same(&left, &right)),
            "!=" => json!(!same(&left, &right)),
            ">" => json!(compare(&left, &right).is_gt()),
            "<" => json!(compare(&left, &right).is_lt()),
            ">=" => json!(compare(&left, &right).is_ge()),
            "<=" => json!(compare(&left, &right).is_le()),
            _ => Value::Null,
        }
    }

    fn component(&mut self, name: &str, args: &[(Option<String>, Expr)]) -> Value {
        let current = PROPS.iter().find(|(n, _)| *n == name);
        let Some((_, props)) = current.or_else(|| RETIRED.iter().find(|(n, _)| *n == name)) else { return Value::Null };
        let mut out = Map::new();
        out.insert("$".into(), json!(name));
        let mut at = 0;
        for (named, expr) in args {
            let slot = match named {
                Some(n) => props.iter().position(|p| p == n),
                None => {
                    at += 1;
                    Some(at - 1)
                }
            };
            let Some(prop) = slot.and_then(|s| props.get(s)) else { continue };
            // A field that reads a variable also writes it.
            if let (Expr::Var(var), "value") = (expr, *prop) {
                out.insert("$bind".into(), json!(var));
            }
            out.insert((*prop).into(), self.eval(expr));
        }
        let out = Value::Object(out);
        if current.is_some() { out } else { retired(name, &out) }
    }

    fn builtin(&mut self, name: &str, args: &[Expr]) -> Value {
        if name == "Each" {
            let (Some(list), Some(var), Some(template)) = (args.first(), args.get(1), args.get(2)) else { return Value::Null };
            let (list, var) = (self.eval(list), words(&self.eval(var)));
            return list
                .as_array()
                .into_iter()
                .flatten()
                .map(|item| {
                    self.locals.push((var.clone(), item.clone()));
                    let value = self.eval(template);
                    self.locals.pop();
                    value
                })
                .collect();
        }
        let var_names = || args.iter().filter_map(|a| if let Expr::Var(n) = a { Some(json!(n)) } else { None }).collect::<Vec<_>>();
        match name {
            "Set" => {
                let value = args.get(1).map_or(Value::Null, |e| self.eval(e));
                return json!({"$do": "set", "name": var_names().first(), "value": value});
            }
            "Reset" => return json!({"$do": "reset", "names": var_names()}),
            _ => {}
        }
        let v: Vec<Value> = args.iter().map(|a| self.eval(a)).collect();
        let first = v.first().cloned().unwrap_or_default();
        let arg = |n: usize| v.get(n).cloned().unwrap_or_default();
        let list = || first.as_array().cloned().unwrap_or_default();
        let nums = || list().iter().filter_map(num).collect::<Vec<f64>>();
        let each = |f: &dyn Fn(f64) -> f64| match &first {
            Value::Array(items) => items.iter().map(|i| num(i).map_or(Value::Null, |n| number(f(n)))).collect(),
            one => num(one).map_or(Value::Null, |n| number(f(n))),
        };
        match name {
            "Action" => Value::Array(match first {
                Value::Array(steps) => steps,
                Value::Null => Vec::new(),
                step => vec![step],
            }),
            "ToAssistant" => json!({"$do": "say", "text": words(&first)}),
            "OpenUrl" => json!({"$do": "open", "url": words(&first)}),
            "Count" => json!(list().len()),
            "First" => list().first().cloned().unwrap_or_default(),
            "Last" => list().last().cloned().unwrap_or_default(),
            "Sum" => number(nums().iter().sum()),
            "Avg" => {
                let n = nums();
                if n.is_empty() { json!(0) } else { number(n.iter().sum::<f64>() / n.len() as f64) }
            }
            "Min" => nums().into_iter().reduce(f64::min).map_or(json!(0), number),
            "Max" => nums().into_iter().reduce(f64::max).map_or(json!(0), number),
            "Round" => {
                let scale = 10f64.powi(num(&arg(1)).unwrap_or(0.) as i32);
                each(&|n| (n * scale).round() / scale)
            }
            "Abs" => each(&f64::abs),
            "Floor" => each(&f64::floor),
            "Ceil" => each(&f64::ceil),
            "Sort" => {
                let (mut items, key) = (list(), words(&arg(1)));
                items.sort_by(|a, b| compare(&field(a, &key), &field(b, &key)));
                if arg(2) == "desc" {
                    items.reverse();
                }
                Value::Array(items)
            }
            "Filter" => {
                let (key, op, want) = (words(&arg(1)), words(&arg(2)), arg(3));
                Value::Array(
                    list()
                        .into_iter()
                        .filter(|item| {
                            let have = field(item, &key);
                            match op.as_str() {
                                "==" => same(&have, &want),
                                "!=" => !same(&have, &want),
                                ">" => compare(&have, &want).is_gt(),
                                "<" => compare(&have, &want).is_lt(),
                                ">=" => compare(&have, &want).is_ge(),
                                "<=" => compare(&have, &want).is_le(),
                                "contains" => match &have {
                                    Value::Array(items) => items.iter().any(|i| same(i, &want)),
                                    other => words(other).to_lowercase().contains(&words(&want).to_lowercase()),
                                },
                                _ => true,
                            }
                        })
                        .collect(),
                )
            }
            _ => Value::Null,
        }
    }
}

/// An answer in the order it reads: prose, and the fences that are something else.
#[derive(Clone, Debug, PartialEq)]
pub enum Part {
    Prose(String),
    View { code: String, open: bool },
    /// The object or list that a `json` or unnamed fence held.
    Data(Value),
    /// `suggest-prompts` and its siblings, by what they suggest. `suggest` draws them, under the turn.
    Suggest { kind: String, lines: Vec<String> },
}

pub fn split(text: &str) -> Vec<Part> {
    // An answer that is nothing but data, as a worker asked for a shape gives it.
    if let Ok(value @ (Value::Object(_) | Value::Array(_))) = serde_json::from_str::<Value>(text.trim()) {
        return vec![Part::Data(value)];
    }
    let mut out: Vec<Part> = Vec::new();
    let mut prose = String::new();
    let mut lines = text.split_inclusive('\n').peekable();
    let flush = |prose: &mut String, out: &mut Vec<Part>| {
        if !prose.trim().is_empty() {
            out.push(Part::Prose(prose.trim_matches('\n').to_string()));
        }
        prose.clear();
    };
    // Inside a fence that is not ours, a fence of ours is only text.
    let mut other: Option<usize> = None;
    while let Some(line) = lines.next() {
        let bare = line.trim();
        let ticks = bare.chars().take_while(|c| *c == '`').count();
        let info = bare[ticks..].trim();
        if let Some(open) = other {
            if ticks >= open && info.is_empty() {
                other = None;
            }
            prose.push_str(line);
            continue;
        }
        // Data gets a card of its own. One that is unfinished, unreadable or set into a list stays code.
        if ticks >= 3 && matches!(info, "json" | "") && line.starts_with('`') {
            let mut block = line.to_string();
            let mut code = String::new();
            for line in lines.by_ref() {
                block.push_str(line);
                let bare = line.trim();
                if bare.len() >= ticks && bare.chars().all(|c| c == '`') {
                    match serde_json::from_str::<Value>(&code) {
                        Ok(value @ (Value::Object(_) | Value::Array(_))) => {
                            flush(&mut prose, &mut out);
                            out.push(Part::Data(value));
                            block.clear();
                        }
                        _ => {}
                    }
                    code.clear();
                    break;
                }
                code.push_str(line);
            }
            prose.push_str(&block);
            continue;
        }
        let view = matches!(info, "openui-lang" | "openui" | "ui-lang");
        let suggest = info.strip_prefix("suggest-").filter(|k| matches!(*k, "prompts" | "commands" | "replies" | "files" | "agents"));
        if ticks < 3 || !(view || suggest.is_some()) {
            other = (ticks >= 3).then_some(ticks);
            prose.push_str(line);
            continue;
        }
        flush(&mut prose, &mut out);
        let mut code = String::new();
        let mut open = true;
        for line in lines.by_ref() {
            let bare = line.trim();
            if bare.len() >= 3 && bare.chars().all(|c| c == '`') {
                open = false;
                break;
            }
            code.push_str(line);
        }
        out.push(match suggest {
            Some(kind) => Part::Suggest { kind: kind.into(), lines: if open { Vec::new() } else { code.lines().map(str::trim).filter(|l| !l.is_empty()).map(str::to_string).collect() } },
            None => Part::View { code, open },
        });
    }
    flush(&mut prose, &mut out);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root(text: &str) -> Value {
        Program::parse(text).root(&HashMap::new()).unwrap_or_default()
    }

    #[test]
    fn a_program_is_read_in_any_order() {
        let tree = root("root = Stack([title, counts])\ncounts = Grid([a], 2)\na = Card(\"Passed\", \"\", [Heading(\"3\", 1)], \"success\")\ntitle = Text(\"Hello\")");
        assert_eq!(tree["$"], "Stack");
        assert_eq!(tree["children"][0]["text"], "Hello");
        assert_eq!(tree["children"][1]["children"][0]["tone"], "success");
        assert_eq!(tree["children"][1]["children"][0]["children"][0]["level"], 1);
    }

    #[test]
    fn a_program_still_being_written_draws_what_it_has() {
        assert_eq!(Program::parse("ro").root(&HashMap::new()), None);
        let tree = root("root = Stack([a, b])\na = Text(\"One\")\nb = Card(\"Tw");
        assert_eq!(tree["children"][0]["text"], "One");
        assert_eq!(tree["children"][1]["title"], "Tw");
        assert_eq!(root("root = Stack([a, later])\na = Text(\"x\")")["children"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn named_arguments_find_their_slots() {
        assert_eq!(root("root = Stat(value=\"1\", label: \"a\")"), json!({"$": "Stat", "value": "1", "label": "a"}));
    }

    #[test]
    fn every_retired_name_still_draws() {
        let calls = [
            ("Checks", r#"[{name: "a"}]"#),
            ("Plan", r#""t", [{text: "a", status: "done"}], "goal""#),
            ("Steps", r#""t", [{title: "a", code: "ls", language: "bash"}]"#),
            ("Findings", r#"[{title: "a"}]"#),
            ("Rows", r#"[{title: "a", meta: "m", text: "t"}]"#),
            ("Timeline", r#"[{title: "a", time: "9:00"}]"#),
            ("Stepper", r#"["a", "b"], 1"#),
            ("Compare", r#"[{name: "a", pros: ["x", "y"], cons: ["z"]}]"#),
            ("KeyValue", r#"[{key: "a", value: "b"}]"#),
            ("Glossary", r#"[{term: "a", definition: "b"}]"#),
            ("Section", r#""t", "x""#),
            ("Verdict", r#""h""#),
            ("EmptyState", r#""x""#),
            ("Panel", r#"[Text("x")], "t", "warn", "f", 2"#),
            ("Details", r#""s", [Text("x")], true"#),
            ("StatRow", r#"[Stat("a", "1"), Stat("b", "2")]"#),
            ("Row", r#"[Text("x")], "between", "sm""#),
            ("Spacer", r#""sm""#),
            ("Diff", r#""a", "b""#),
            ("Breakdown", r#"[{label: "a", value: 1}]"#),
        ];
        assert_eq!(calls.map(|c| c.0).to_vec(), RETIRED.iter().map(|r| r.0).collect::<Vec<_>>());
        for (name, args) in calls {
            assert!(!PROPS.iter().any(|(n, _)| *n == name), "{name} is taught again");
            let tree = root(&format!("root = {name}({args})"));
            if name == "Spacer" {
                assert_eq!(tree, Value::Null);
            } else {
                assert!(PROPS.iter().any(|(n, _)| tree["$"] == *n), "{name}: {tree}");
            }
            // Nor does one that has only begun, or was given the wrong kind of thing, stop the rest.
            for args in ["", "null, null, null", "1, 2, 3", "[1, null, \"a\", {", "\"a\", \"b\", \"c\""] {
                assert_eq!(root(&format!("root = Stack([Text(\"x\"), late])\nlate = {name}({args}"))["children"][0]["text"], "x");
            }
        }
        assert_eq!(root("root = Unheard([\"a\"])"), Value::Null);
    }

    #[test]
    fn retired_checks_inside_tabs_are_a_card_of_rows() {
        let tree = root(r#"root = Tabs([{label: "CI", children: [Checks([{name: "Build", state: "pass", detail: "2m"}, {name: "Lint"}, {}], "Run"), Checks([{name: "Unit"}])]}])"#);
        let kids = &tree["tabs"][0]["children"];
        assert_eq!(kids[0], json!({"$": "Card", "title": "Run", "children": [{"$": "List", "items": [{"text": "Build", "state": "pass", "meta": "2m"}, {"text": "Lint"}]}]}));
        assert_eq!(kids[1], json!({"$": "Card", "children": [{"$": "List", "items": [{"text": "Unit"}]}]}));
        assert_eq!(root(r#"root = Checks(title="Run", items=[{name: "Build", state: "pass", detail: "2m"}, {name: "Lint"}])"#), kids[0]);
    }

    #[test]
    fn retired_findings_are_toned_by_severity() {
        let tree = root(r#"root = Findings([{title: "a", severity: "Critical", location: "x.rs:1", text: "Leaks", fix: "Close it"}, {title: "b", severity: "high"}, {title: "c", severity: "medium", fix: "Wait"}, {title: "d", severity: "low"}, {title: "e", severity: "info"}, {title: "f", severity: "odd"}, {title: "g"}], "Review")"#);
        assert_eq!(tree["title"], "Review");
        assert_eq!(
            tree["children"][0]["items"],
            json!([
                {"text": "a", "state": "Critical", "tone": "error", "meta": "x.rs:1 - Leaks - Fix: Close it"},
                {"text": "b", "state": "high", "tone": "error"},
                {"text": "c", "state": "medium", "tone": "warn", "meta": "Fix: Wait"},
                {"text": "d", "state": "low", "tone": "info"},
                {"text": "e", "state": "info", "tone": "neutral"},
                {"text": "f", "state": "odd"},
                {"text": "g"},
            ])
        );
    }

    #[test]
    fn a_retired_stepper_counts_from_one() {
        let states = |text: &str| root(text)["items"].as_array().unwrap().iter().map(|i| words(&i["state"])).collect::<Vec<_>>();
        assert_eq!(root(r#"root = Stepper(["Plan", "Build", "Ship"], 2)"#), json!({"$": "List", "items": [{"text": "Plan", "state": "done"}, {"text": "Build", "state": "active"}, {"text": "Ship", "state": "pending"}]}));
        assert_eq!(states(r#"root = Stepper(["a", "b"], 3)"#), ["done", "done"]);
        assert_eq!(states(r#"root = Stepper(["a", "b"]"#), ["pending", "pending"]);
    }

    #[test]
    fn a_retired_verdict_leads_with_its_headline() {
        assert_eq!(root(r#"root = Verdict("Ship it", "success", "All green", ["12 passed", "0 failed"])"#), json!({"$": "Callout", "title": "Ship it", "tone": "success", "lead": true, "text": "All green \u{b7} 12 passed \u{b7} 0 failed"}));
        assert_eq!(root(r#"root = Verdict(headline="Ship it")"#), json!({"$": "Callout", "title": "Ship it", "lead": true}));
    }

    #[test]
    fn a_retired_diff_is_signed_line_by_line() {
        assert_eq!(root(r#"root = Diff("a\nb", "c", "x.rs")"#), json!({"$": "Code", "text": "-a\n-b\n+c", "language": "diff", "title": "x.rs"}));
        assert_eq!(root(r#"root = Diff("@@ -1 +1 @@", "c")"#)["text"], "@@ -1 +1 @@\n-@@ -1 +1 @@\n+c");
    }

    #[test]
    fn a_retired_breakdown_is_a_bar_chart() {
        assert_eq!(root(r#"root = Breakdown([{label: "Input", value: 3}, {label: "Output", value: 1.5}], "Tokens")"#), json!({"$": "Chart", "kind": "bar", "labels": ["Input", "Output"], "series": [{"name": "Tokens", "values": [3, 1.5]}], "title": "Tokens"}));
        let bare = root(r#"root = Breakdown([{label: "a", value: 1}])"#);
        assert_eq!((&bare["series"][0]["name"], &bare["title"]), (&json!("Value"), &Value::Null));
    }

    #[test]
    fn functions_compose_and_variables_rule() {
        let text = "$min = 2\nrows = [{n: 1, k: \"a\"}, {n: 3, k: \"b\"}, {n: 5, k: \"c\"}]\nshown = @Filter(rows, \"n\", \">=\", $min)\nroot = Stack([Text(\"\" + @Count(shown) + \" of \" + @Sum(rows.n)), Stack(@Each(shown, \"r\", Text(r.k))), Slider(\"m\", 0, 5, 1, $min)])";
        let program = Program::parse(text);
        let tree = program.root(&HashMap::new()).unwrap();
        assert_eq!(tree["children"][0]["text"], "2 of 9");
        assert_eq!(tree["children"][1]["children"][1]["text"], "c");
        assert_eq!((&tree["children"][2]["$bind"], &tree["children"][2]["value"]), (&json!("min"), &json!(2)));
        let moved = program.root(&HashMap::from([("min".to_string(), json!(5))])).unwrap();
        assert_eq!(moved["children"][0]["text"], "1 of 9");
    }

    #[test]
    fn operators_bind_as_they_do_everywhere() {
        assert_eq!(root("root = 1 + 2 * 3 == 7 && !false ? \"yes\" : \"no\""), "yes");
        assert_eq!(root("root = (1 + 2) * -3"), -9);
        assert_eq!(root("root = 7 / 0"), Value::Null);
    }

    #[test]
    fn a_loop_of_references_ends() {
        let program = Program::parse("root = Stack([a])\na = Stack([b])\nb = Stack([a])");
        assert!(program.root(&HashMap::new()).is_some());
    }

    #[test]
    fn actions_say_what_they_do() {
        let tree = root("root = Button(\"Go\", Action([@Set($x, 1), @ToAssistant(\"Do it\"), @Reset($x, $y)]))");
        assert_eq!(tree["action"], json!([{"$do": "set", "name": "x", "value": 1}, {"$do": "say", "text": "Do it"}, {"$do": "reset", "names": ["x", "y"]}]));
    }

    #[test]
    fn a_finished_json_fence_is_data() {
        assert_eq!(split("Said:\n```json\n{\"a\":1}\n```\nDone."), vec![Part::Prose("Said:".into()), Part::Data(json!({"a": 1})), Part::Prose("Done.".into())]);
        assert_eq!(split(" {\"a\": []}\n"), vec![Part::Data(json!({"a": []}))]);
        for code in ["```json\n{\"a\":", "```json\n{a}\n```", "```json\n3\n```", "- x\n  ```json\n  {}\n  ```"] {
            assert_eq!(split(code), vec![Part::Prose(code.into())]);
        }
    }

    #[test]
    fn an_answer_splits_at_its_own_fences_only() {
        let text = "Before.\n```openui-lang\nroot = Text(\"x\")\n```\nAfter.\n```ts\nconst a = 1\n```\n```suggest-prompts\nOne | Do one\n```\n";
        let parts = split(text);
        assert_eq!(parts[0], Part::Prose("Before.".into()));
        assert_eq!(parts[1], Part::View { code: "root = Text(\"x\")\n".into(), open: false });
        assert_eq!(parts[2], Part::Prose("After.\n```ts\nconst a = 1\n```".into()));
        assert_eq!(parts[3], Part::Suggest { kind: "prompts".into(), lines: vec!["One | Do one".into()] });
        assert_eq!(split("```openui-lang\nroot = "), vec![Part::View { code: "root = ".into(), open: true }]);
    }
}
