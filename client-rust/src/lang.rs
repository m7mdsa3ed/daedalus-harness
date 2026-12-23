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
        let Some((_, props)) = PROPS.iter().find(|(n, _)| *n == name) else { return Value::Null };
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
        Value::Object(out)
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
    /// `suggest-prompts` and its siblings, by what they suggest. `suggest` draws them, under the turn.
    Suggest { kind: String, lines: Vec<String> },
}

pub fn split(text: &str) -> Vec<Part> {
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
