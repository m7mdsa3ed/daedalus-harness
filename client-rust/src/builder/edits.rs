//! Whether what the assistant proposed is in the draft already: its edits are played over the draft
//! as the server would apply them, and it is there when nothing would change.

use super::model::{edit_list, list, node, port_of, put, text, truthy};
use serde_json::{Value, json};

/// The same with every object's keys in order and nothing said as nothing left out.
fn sorted(v: &Value) -> Value {
    match v {
        Value::Array(a) => a.iter().map(sorted).collect(),
        Value::Object(o) => {
            let mut keys: Vec<&String> = o.keys().collect();
            keys.sort();
            Value::Object(keys.into_iter().map(|k| (k.clone(), sorted(&o[k]))).collect())
        }
        other => other.clone(),
    }
}

/// What the engine runs: without places, drawn lines, link ids and the way the graph flows.
fn meaning(def: &Value, settings: &Value) -> Value {
    let without = |v: &Value, keys: &[&str]| {
        let mut v = v.clone();
        keys.iter().for_each(|k| put(&mut v, k, None));
        v
    };
    let mut nodes: Vec<Value> = list(def, "nodes").iter().map(|n| without(n, &["position"])).collect();
    nodes.sort_by(|a, b| text(a, "id").cmp(text(b, "id")));
    let mut edges: Vec<String> = list(def, "edges").iter().map(|e| format!("{}.{}->{}", text(e, "source"), port_of(e), text(e, "target"))).collect();
    edges.sort();
    let each = |key: &str, keys: &[&str]| -> Value { list(def, key).iter().map(|v| without(v, keys)).collect() };
    sorted(&json!({
        "nodes": nodes,
        "edges": edges,
        "triggers": each("triggers", &["position", "route"]),
        "interrupts": each("interrupts", &["position"]),
        "on": each("on", &["position"]),
        "onFailure": def["onFailure"],
        "maxAgeDays": def["maxAgeDays"],
        "settingsSchema": def["settingsSchema"],
        "settings": settings,
    }))
}

fn quick(s: &Value) -> Value {
    let mut step = json!({"id": s["id"], "type": s["type"], "config": if s["config"].is_object() { s["config"].clone() } else { json!({}) }});
    for key in ["name", "notes"] {
        if truthy(&s[key]) {
            step[key] = s[key].clone();
        }
    }
    step
}

fn merge(target: &mut Value, patch: &Value) {
    for (k, v) in patch.as_object().into_iter().flatten() {
        put(target, k, Some(v.clone()).filter(|v| !v.is_null()));
    }
}

fn whole(v: &Value) -> Value {
    v.as_f64().map_or(Value::Null, |n| json!(n.floor() as i64))
}

/// One edit over the draft. False when what it is about is gone, so the change is not there.
fn apply(def: &mut Value, settings: &mut Value, op: &Value) -> bool {
    let id = text(op, "id");
    match text(op, "op") {
        "add_node" => {
            let mut added = quick(&op["node"]);
            for key in ["onError", "retry"] {
                if truthy(&op["node"][key]) {
                    added[key] = op["node"][key].clone();
                }
            }
            edit_list(def, "nodes", |l| match l.iter_mut().find(|n| n["id"] == added["id"]) {
                Some(n) => *n = added,
                None => l.push(added),
            });
        }
        "update_node" => {
            let Some(mut n) = node(def, id).cloned() else { return false };
            if let Some(name) = op.get("name") {
                put(&mut n, "name", Some(name.clone()).filter(truthy));
            }
            if op["config"].is_object() {
                if op["replaceConfig"] == true { n["config"] = op["config"].clone() } else { merge(&mut n["config"], &op["config"]) }
            }
            for key in ["notes", "onError", "retry"] {
                if let Some(v) = op.get(key) {
                    put(&mut n, key, Some(v.clone()).filter(|v| !v.is_null()));
                }
            }
            super::model::replace(def, "nodes", id, n);
        }
        "remove_node" => {
            edit_list(def, "nodes", |l| l.retain(|n| n["id"] != id));
            edit_list(def, "edges", |l| l.retain(|e| e["source"] != id && e["target"] != id));
        }
        kind @ ("connect" | "disconnect") => {
            let (from, to, port) = (text(op, "from"), text(op, "to"), op["port"].as_str().unwrap_or("out"));
            if kind == "connect" && (node(def, from).is_none() || node(def, to).is_none()) {
                return false;
            }
            edit_list(def, "edges", |l| {
                l.retain(|e| !(e["source"] == from && port_of(e) == port));
                if kind == "connect" {
                    l.push(json!({"id": "", "source": from, "target": to, "sourcePort": port}));
                }
            });
        }
        "set_triggers" => def["triggers"] = op["triggers"].clone(),
        "set_interrupts" => def["interrupts"] = op["interrupts"].clone(),
        "set_handler" => {
            let h = &op["handler"];
            let mut handler = json!({"id": h["id"], "event": h["event"], "steps": list(h, "steps").iter().map(quick).collect::<Vec<_>>()});
            if truthy(&h["when"]) {
                handler["when"] = h["when"].clone();
            }
            edit_list(def, "on", |l| match l.iter_mut().find(|x| x["id"] == h["id"]) {
                Some(x) => *x = handler,
                None => l.push(handler),
            });
        }
        "remove_handler" => edit_list(def, "on", |l| l.retain(|h| h["id"] != id)),
        "set_on_failure" => {
            let steps: Vec<Value> = list(op, "steps").iter().map(quick).collect();
            put(def, "onFailure", (!steps.is_empty()).then(|| json!(steps)));
        }
        "set_options" => {
            if let Some(days) = op.get("maxAgeDays") {
                put(def, "maxAgeDays", Some(whole(days)).filter(|v| !v.is_null()));
            }
            if let Some(schema) = op.get("settingsSchema") {
                put(def, "settingsSchema", Some(schema.clone()).filter(|s| s.as_object().is_some_and(|o| !o.is_empty())));
            }
        }
        "set_settings" => {
            if op["replace"] == true {
                *settings = json!({});
            }
            merge(settings, &op["settings"]);
        }
        _ => {}
    }
    true
}

pub fn on_canvas(def: &Value, settings: &Value, ops: &[Value]) -> bool {
    let empty = json!({});
    let settings = if settings.is_object() { settings } else { &empty };
    let (mut next, mut set) = (def.clone(), settings.clone());
    ops.iter().all(|op| apply(&mut next, &mut set, op)) && meaning(&next, &set) == meaning(def, settings)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_proposal_is_there_once_it_would_change_nothing() {
        let def = json!({
            "nodes": [{"id": "a", "type": "set", "config": {"x": 1, "y": 2}, "position": {"x": 1, "y": 1}, "name": "A"}, {"id": "b", "type": "end", "config": {}}],
            "edges": [{"id": "e", "source": "a", "target": "b", "route": [], "label": "x"}],
            "triggers": [{"id": "t", "type": "manual", "position": {"x": 0, "y": 0}}]
        });
        let there = |ops: Value| on_canvas(&def, &json!({"k": 1}), ops.as_array().unwrap());
        assert!(there(json!([])));
        assert!(there(json!([{"op": "add_node", "node": {"id": "a", "type": "set", "name": "A", "config": {"y": 2, "x": 1}}}, {"op": "connect", "from": "a", "to": "b"}])));
        assert!(!there(json!([{"op": "add_node", "node": {"id": "c", "type": "end"}}])));
        assert!(!there(json!([{"op": "update_node", "id": "a", "config": {"x": 3}}])));
        assert!(there(json!([{"op": "update_node", "id": "a", "config": {"x": 1, "z": null}}])));
        assert!(!there(json!([{"op": "update_node", "id": "gone", "name": "x"}])), "what it is about is gone");
        assert!(!there(json!([{"op": "connect", "from": "a", "to": "gone"}])));
        assert!(there(json!([{"op": "remove_node", "id": "gone"}, {"op": "disconnect", "from": "b"}, {"op": "remove_handler", "id": "h"}])));
        assert!(there(json!([{"op": "set_triggers", "triggers": [{"id": "t", "type": "manual"}]}, {"op": "set_settings", "settings": {"k": 1}}, {"op": "set_options", "maxAgeDays": null}, {"op": "set_on_failure", "steps": []}])));
        assert!(!there(json!([{"op": "set_settings", "settings": {}, "replace": true}])));
    }
}
