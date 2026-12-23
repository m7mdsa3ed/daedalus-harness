//! The pure half of the decision table: what a cell's text means, how a cell is written back as
//! text, and the edits the grid makes. A cell is one line in a small language:
//!
//! ```text
//! (empty)        any value; the row has no such key
//! pass           the text            5, true, null   a number, a boolean, null
//! a, b           any of the two      =value >= 15    an expression
//! "5"            the text, not the number; also how a text with a comma is written
//! ["a"], {...}   JSON, for what the rest cannot say
//! ```

use super::{
    model::{self, list, number, put, text},
    readable::re,
};
use serde_json::{Value, json};

re!(ID, r"^[A-Za-z_]\w*$");
re!(NUMBER, r"^-?\d+(\.\d+)?$");

fn in_quotes(s: &str) -> bool {
    s.len() >= 2 && s.starts_with('"') && s.ends_with('"')
}

fn scalar(s: &str) -> Value {
    if in_quotes(s)
        && let Ok(Value::String(v)) = serde_json::from_str(s)
    {
        return json!(v);
    }
    match s {
        "true" => json!(true),
        "false" => json!(false),
        "null" => Value::Null,
        _ if NUMBER.is_match(s) => number(s.parse().unwrap_or_default()),
        _ => json!(s),
    }
}

/// The cell a line of text means. Nothing: any value, so the row has no cell.
pub fn parse_cell(input: &str) -> Option<Value> {
    let s = input.trim();
    Some(match s.chars().next()? {
        '=' => json!(s),
        '[' | '{' => serde_json::from_str(s).unwrap_or_else(|_| json!(s)),
        _ if in_quotes(s) => scalar(s),
        _ if s.contains(',') => s.split(',').map(str::trim).filter(|p| !p.is_empty()).map(scalar).collect(),
        _ => scalar(s),
    })
}

/// A cell as text. Reading it back always gives the cell; what plain text would change is JSON.
pub fn format_cell(cell: Option<&Value>) -> String {
    let Some(cell) = cell.filter(|c| c.as_str().is_none_or(|s| !s.trim().is_empty())) else { return String::new() };
    let bare = |v: &Value| v.as_str().map_or_else(|| v.to_string(), str::to_string);
    let same = |s: &str, v: &Value| parse_cell(s).unwrap_or_default() == *v;
    let said = match cell {
        Value::Array(a) if a.iter().all(|x| !x.is_array() && !x.is_object()) => a.iter().map(|x| if x.as_str().is_some_and(|s| !same(s, x)) { x.to_string() } else { bare(x) }).collect::<Vec<_>>().join(", "),
        other => bare(other),
    };
    if same(&said, cell) { said } else { cell.to_string() }
}

/// What to say beside a cell about what it is.
pub fn cell_tag(cell: Option<&Value>) -> &'static str {
    match cell {
        None => "any",
        Some(Value::String(s)) if matches!(s.trim(), "" | "*" | "-") => "any",
        Some(Value::String(s)) if s.starts_with('=') => "expr",
        Some(Value::Array(_)) => "any of",
        _ => "",
    }
}

/// The columns and rows a step holds, whatever a definition written elsewhere put there.
pub fn read(config: &Value) -> (Vec<Value>, Vec<Value>) {
    let own = |key: &str| list(config, key).iter().filter(|v| v.is_object()).cloned().collect();
    (own("inputs"), own("rules"))
}

pub fn set_cell(rule: &Value, input: &str, typed: &str) -> Value {
    let mut when = rule["when"].clone();
    put(&mut when, input, parse_cell(typed));
    model::with(rule.clone(), "when", Some(when))
}

pub fn new_input_id(inputs: &[Value]) -> String {
    (inputs.len() + 1..).map(|n| format!("input_{n}")).find(|id| !inputs.iter().any(|i| i["id"] == **id)).unwrap_or_default()
}

pub fn input_problem(inputs: &[Value], index: usize, id: &str) -> Option<&'static str> {
    if !ID.is_match(id) {
        return Some("Letters, digits and _, not starting with a digit");
    }
    inputs.iter().enumerate().any(|(n, i)| n != index && i["id"] == id).then_some("Another input has this id")
}

/// A column by another name. Its cells follow it and keep their order, so a row reads the same.
pub fn rename_input(inputs: &[Value], rules: &[Value], from: &str, to: &str) -> (Vec<Value>, Vec<Value>) {
    let inputs = inputs.iter().map(|i| if i["id"] == from { model::with(i.clone(), "id", Some(json!(to))) } else { i.clone() }).collect();
    let row = |r: &Value| {
        let Some(when) = r["when"].as_object().filter(|w| w.contains_key(from)) else { return r.clone() };
        let when: model::Obj = when.iter().map(|(k, v)| (if k == from { to.to_string() } else { k.clone() }, v.clone())).collect();
        model::with(r.clone(), "when", Some(when.into()))
    };
    (inputs, rules.iter().map(row).collect())
}

pub fn remove_input(inputs: &[Value], rules: &[Value], id: &str) -> (Vec<Value>, Vec<Value>) {
    let row = |r: &Value| {
        let mut r = r.clone();
        if let Some(when) = r.get_mut("when").and_then(Value::as_object_mut) {
            when.shift_remove(id);
        }
        r
    };
    (inputs.iter().filter(|i| i["id"] != id).cloned().collect(), rules.iter().map(row).collect())
}

/// Rows are tried in order, so where one stands is its priority.
pub fn moved<T: Clone>(list: &[T], index: usize, by: isize) -> Vec<T> {
    let mut next = list.to_vec();
    let to = index as isize + by;
    if index < next.len() && to >= 0 && (to as usize) < next.len() {
        let item = next.remove(index);
        next.insert(to as usize, item);
    }
    next
}

pub fn format_output(output: Option<&Value>) -> String {
    output.map(Value::to_string).unwrap_or_default()
}

/// Empty is no output; anything else has to be JSON.
pub fn parse_output(typed: &str) -> Result<Option<Value>, ()> {
    let s = typed.trim();
    if s.is_empty() { Ok(None) } else { serde_json::from_str(s).map(Some).map_err(|_| ()) }
}

/// The ports the rows lead to, for the next row to pick from.
pub fn row_ports(rules: &[Value]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for port in rules.iter().map(|r| text(r, "port")).filter(|p| !p.is_empty()) {
        if !out.iter().any(|p| p == port) {
            out.push(port.into());
        }
    }
    out
}

pub fn port_problem(port: &Value) -> Option<&'static str> {
    match port.as_str().unwrap_or_default() {
        "" => Some("Every row needs a port: where the run goes when this row matches"),
        "error" => Some("A row cannot lead to \"error\""),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_a_line_of_text_means() {
        for (typed, cell) in [
            ("pass", json!("pass")),
            ("  pass  ", json!("pass")),
            ("5", json!(5)),
            ("-2.5", json!(-2.5)),
            ("true", json!(true)),
            ("null", Value::Null),
            ("\"5\"", json!("5")),
            ("\"a, b\"", json!("a, b")),
            ("*", json!("*")),
            ("=value >= 15", json!("=value >= 15")),
            ("a, b", json!(["a", "b"])),
            ("a,b,", json!(["a", "b"])),
            ("1, two, true", json!([1, "two", true])),
            ("[\"a\"]", json!(["a"])),
            ("{\"k\": 1}", json!({"k": 1})),
            ("[oops", json!("[oops")),
            ("\"oops", json!("\"oops")),
        ] {
            assert_eq!(parse_cell(typed), Some(cell), "{typed}");
        }
        assert_eq!((parse_cell(""), parse_cell("   ")), (None, None));
    }

    #[test]
    fn a_cell_written_back_reads_the_same() {
        let cells = json!(["pass", "5", 5, true, false, null, "true", "null", "a, b", "*", "-", "=value > 1", ["a", "b"], ["a"], [], [1, "1", true, "true"], ["x,y", "z"], ["=x", "b"], [["nested"]], {"k": [1]}, " padded", "[x", "\"quoted\"", 0, -1.5]);
        for cell in cells.as_array().unwrap() {
            assert_eq!(parse_cell(&format_cell(Some(cell))).as_ref(), Some(cell), "through {:?}", format_cell(Some(cell)));
        }
        assert_eq!((format_cell(None), format_cell(Some(&json!("")))), (String::new(), String::new()));
        assert_eq!([json!("5"), json!(["a", "b"]), json!(["a"])].map(|c| format_cell(Some(&c))), ["\"5\"", "a, b", "[\"a\"]"]);
        assert_eq!(["", "*", "-", "pass", "a, b", "=x", "5", "[\"a\"]"].map(|t| cell_tag(parse_cell(t).as_ref())), ["any", "any", "any", "", "any of", "expr", "", "any of"]);
    }

    #[test]
    fn columns_are_renamed_and_removed_with_their_cells() {
        let rule = json!({"label": "r", "when": {"a": "x", "b": 1}, "port": "go", "output": {"n": 1}});
        assert_eq!(set_cell(&rule, "a", "y, z")["when"], json!({"a": ["y", "z"], "b": 1}));
        assert_eq!(set_cell(&rule, "a", ""), json!({"label": "r", "when": {"b": 1}, "port": "go", "output": {"n": 1}}));
        assert_eq!(set_cell(&json!({"port": "go"}), "a", "x")["when"], json!({"a": "x"}));
        let inputs = [json!({"id": "a", "label": "A", "value": "=state.a"}), json!({"id": "b", "value": "=state.b"})];
        let rules = [json!({"when": {"a": "x", "b": 1}, "port": "p"}), json!({"when": {"b": 2}, "port": "q"}), json!({"port": "r"})];
        let (i, r) = rename_input(&inputs, &rules, "a", "alpha");
        assert_eq!(i[0], json!({"id": "alpha", "label": "A", "value": "=state.a"}));
        assert_eq!(r[0]["when"].to_string(), r#"{"alpha":"x","b":1}"#, "the cells keep their order");
        assert_eq!(r[1..], rules[1..]);
        let (i, r) = remove_input(&inputs, &rules, "b");
        assert_eq!((i.len(), &r[0]["when"], &r[1]["when"], r[2].get("when")), (1, &json!({"a": "x"}), &json!({}), None));
        assert_eq!((new_input_id(&[]), new_input_id(&[json!({"id": "input_2"})])), ("input_1".into(), "input_3".into()));
        assert_eq!((input_problem(&inputs, 0, "alpha"), input_problem(&inputs, 0, "a")), (None, None));
        assert!(input_problem(&inputs, 0, "b").unwrap().contains("Another input"));
        assert!(["1x", ""].iter().all(|id| input_problem(&inputs, 0, id).unwrap().contains("Letters, digits")));
    }

    #[test]
    fn rows_ports_and_outputs() {
        assert_eq!((moved(&[1, 2, 3], 0, 1), moved(&[1, 2, 3], 2, -1), moved(&[1, 2], 0, -1), moved(&[1, 2], 1, 1)), (vec![2, 1, 3], vec![1, 3, 2], vec![1, 2], vec![1, 2]));
        assert_eq!(row_ports(&[json!({"port": "a"}), json!({"port": ""}), json!({"port": "b"}), json!({"port": "a"}), json!({})]), ["a", "b"]);
        assert_eq!(port_problem(&json!("go")), None);
        assert!(port_problem(&json!("")).is_some() && port_problem(&Value::Null).is_some() && port_problem(&json!("error")).unwrap().contains("\"error\""));
        assert_eq!((parse_output(""), parse_output("5"), parse_output("{oops")), (Ok(None), Ok(Some(json!(5))), Err(())));
        assert_eq!((format_output(None), format_output(Some(&json!({"n": 1})))), (String::new(), "{\"n\":1}".into()));
        assert_eq!(read(&json!({"inputs": "nope", "rules": [1, null, {"port": "a"}]})), (vec![], vec![json!({"port": "a"})]));
        assert_eq!(read(&Value::Null), (vec![], vec![]));
    }
}
