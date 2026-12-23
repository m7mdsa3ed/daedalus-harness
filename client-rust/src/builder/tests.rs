//! The builder's logic held to what the React builder answers for the server's own templates.
//! `node scripts/builder-snapshot.mjs` writes what is read here.

use super::{
    meta::{self, FactTone},
    model::{Types, list, nodes, text},
    outline, readable, structure,
};
use serde_json::{Value, json};

pub fn types() -> Types {
    let all: Vec<Value> = serde_json::from_str(include_str!("../../tests/builder/node-types.json")).unwrap();
    Types::new(all)
}

/// The kept templates, or every one of them when they have been written to /tmp with `--all`.
pub fn templates() -> Value {
    match std::env::var("BUILDER_ALL") {
        Ok(path) => serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap(),
        Err(_) => serde_json::from_str(include_str!("../../tests/builder/templates.json")).unwrap(),
    }
}

fn pt(p: meta::Pt) -> Value {
    json!({"x": p.0, "y": p.1})
}

fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(a), Value::Number(b)) => (a.as_f64().unwrap() - b.as_f64().unwrap()).abs() < 0.01,
        (Value::Object(a), Value::Object(b)) => a.len() == b.len() && a.iter().all(|(k, v)| b.get(k).is_some_and(|w| same(v, w))),
        (Value::Array(a), Value::Array(b)) => a.len() == b.len() && a.iter().zip(b).all(|(v, w)| same(v, w)),
        _ => a == b,
    }
}

#[track_caller]
fn is(place: &str, ours: Value, theirs: &Value) {
    assert!(same(&ours, theirs), "{place}\n  ours   {ours}\n  theirs {theirs}");
}

#[test]
fn every_card_says_and_measures_what_the_web_one_does() {
    let types = types();
    for (slug, t) in templates().as_object().unwrap() {
        let def = &t["definition"];
        for n in nodes(def) {
            let (id, info) = (text(n, "id"), types.of(n));
            let want = &t["nodes"][id];
            let place = format!("{slug}/{id}");
            is(&format!("{place} said"), json!(readable::step(n, info)), &want["said"]);
            is(&format!("{place} summary"), json!(meta::summary(n, info)), &want["summary"]);
            is(&format!("{place} raw"), json!(meta::raw_summary(n, info)), &want["raw"]);
            is(&format!("{place} ports"), meta::ports(n, info).iter().map(|p| json!(p.id)).collect(), &list(want, "ports").iter().map(|p| p["id"].clone()).collect());
            let tone = |t: FactTone| match t { FactTone::Write => "write", FactTone::Warn => "warn", FactTone::Muted => "muted" };
            is(&format!("{place} facts"), meta::facts(n, info).into_iter().map(|(label, t)| json!({"label": label, "tone": tone(t)})).collect(), &want["facts"]);
            for (way, down) in [("right", false), ("down", true)] {
                is(&format!("{place} height {way}"), json!(meta::node_height(n, info, down)), &want[way]);
                let a = meta::anchors(n, info, down);
                let outputs: serde_json::Map<String, Value> = a.outputs.iter().map(|(id, p)| (id.clone(), pt(*p))).collect();
                is(&format!("{place} anchors {way}"), json!({"input": pt(a.input), "outputs": outputs}), &want["anchors"][way]);
            }
        }
    }
}

#[test]
fn every_trigger_interrupt_and_handler_reads_the_same() {
    let types = types();
    for (slug, t) in templates().as_object().unwrap() {
        let def = &t["definition"];
        let triggers: Value = list(def, "triggers").iter().map(|t| json!({"said": readable::trigger(t), "summary": meta::trigger_summary(t), "height": meta::trigger_height(t)})).collect();
        is(&format!("{slug} triggers"), triggers, &t["triggers"]);
        let interrupts: Value = list(def, "interrupts")
            .iter()
            .map(|i| {
                let name = meta::goto_name(def, i);
                let name = name.as_deref();
                json!({"title": meta::interrupt_title(i, name), "how": meta::interrupt_how(i, name), "height": meta::interrupt_height(i, name)})
            })
            .collect();
        is(&format!("{slug} interrupts"), interrupts, &t["interrupts"]);
        let handlers: Value = list(def, "on").iter().map(|h| json!({"title": meta::handler_title(h), "summary": meta::handler_summary(h), "height": meta::handler_height(h, &types)})).collect();
        is(&format!("{slug} handlers"), handlers, &t["handlers"]);
        for (key, ours) in [("triggers", meta::trigger_ties(def)), ("interrupts", meta::interrupt_ties(def)), ("handlers", meta::handler_ties(def))] {
            let ours: Vec<_> = ours.into_iter().map(|t| [t.id, t.source, t.target, t.label]).collect();
            let theirs: Vec<_> = list(&t["links"], key).iter().map(|l| ["id", "source", "target", "label"].map(|k| text(l, k).to_string())).collect();
            assert_eq!(ours, theirs, "{slug} {key} links");
        }
    }
}

#[test]
fn every_outline_and_state_key_is_the_same() {
    let types = types();
    for (slug, t) in templates().as_object().unwrap() {
        let def = &t["definition"];
        let lines = outline::build(def, &types);
        assert_eq!(outline::as_text(&lines), text(t, "outline"), "{slug}");
        let groups: Value = outline::groups(&lines, def).unwrap_or_default().iter().map(|g| json!([g.id, outline::as_text(&g.lines)])).collect();
        is(&format!("{slug} groups"), groups, &t["groups"]);
        let uses = |list: &[structure::Use]| -> Vec<[String; 4]> { list.iter().map(|u| [u.card.clone(), u.step.clone(), Some(u.name.clone()), u.place.clone()].map(Option::unwrap_or_default)).collect() };
        let theirs = |v: &Value, key: &str| -> Vec<[String; 4]> { list(v, key).iter().map(|u| ["cardId", "stepId", "name", "where"].map(|k| text(u, k).to_string())).collect() };
        let usage = structure::state_usage(def, &types);
        let want = list(&t["state"], "keys");
        assert_eq!(usage.keys.iter().map(|k| k.key.as_str()).collect::<Vec<_>>(), want.iter().map(|k| text(k, "key")).collect::<Vec<_>>(), "{slug}");
        for (k, w) in usage.keys.iter().zip(want) {
            assert_eq!((uses(&k.writes), uses(&k.reads)), (theirs(w, "writes"), theirs(w, "reads")), "{slug} {}", k.key);
        }
        let e = meta::effects(def, &types);
        is(&format!("{slug} effects"), json!({"calls": e.calls, "answers": e.answers, "writes": e.writes, "reads": e.reads, "ai": e.ai, "messages": e.messages}), &t["effects"]);
    }
}

/// ELK's answer for a template, put on its definition.
fn elk(t: &Value, way: &str) -> Value {
    let mut def = t["definition"].clone();
    let l = &t["layout"][way];
    let at = |p: &Value| json!({"x": p[0], "y": p[1]});
    def["layout"] = json!({"direction": way});
    for (key, from) in [("nodes", "nodes"), ("triggers", "triggers")] {
        for v in def[key].as_array_mut().unwrap() {
            let p = at(&l[from][v["id"].as_str().unwrap()]);
            v["position"] = p;
        }
    }
    for e in def["edges"].as_array_mut().unwrap() {
        let route: Value = l["routes"][e["id"].as_str().unwrap()].as_array().unwrap().iter().map(at).collect();
        e["route"] = route;
    }
    def
}

/// How far the ranks and rows are from ELK's, on average, and how the two compare to look at.
#[test]
fn a_tidied_signal_is_as_good_as_the_web_ones() {
    use super::layout::{check, tidy};
    let types = types();
    let (mut ours, mut theirs, mut far, mut same_rank, mut count) = (0, 0, 0., 0, 0);
    let mut bad = Vec::new();
    for (slug, t) in templates().as_object().unwrap() {
        for way in ["right", "down"] {
            let down = way == "down";
            let laid = tidy(&t["definition"], &types, down);
            let elk = elk(t, way);
            let (a, b) = (check::look(&laid, &types), check::look(&elk, &types));
            let mut off = (0., 0.);
            if std::env::var("BUILDER_SHOW").is_ok_and(|s| format!("{slug} {way}").starts_with(&s)) {
                for (n, m) in nodes(&laid).iter().zip(nodes(&elk)) {
                    println!("    {} {:?} theirs {:?} h {}", text(n, "id"), super::model::spot(n).unwrap(), super::model::spot(m).unwrap(), meta::node_height(n, types.of(n), down));
                }
                for (e, f) in list(&laid, "edges").iter().zip(list(&elk, "edges")) {
                    println!("    ~ {} {:?}\n        {:?}", text(e, "id"), meta::route_of(e), meta::route_of(f));
                }
            }
            for (n, m) in nodes(&laid).iter().zip(nodes(&elk)) {
                let (p, q) = (super::model::spot(n).unwrap(), super::model::spot(m).unwrap());
                let (along, across) = if down { (p.1 - q.1, p.0 - q.0) } else { (p.0 - q.0, p.1 - q.1) };
                off = (off.0 + along.abs(), off.1 + across.abs());
                same_rank += (along.abs() < 1.) as usize;
                count += 1;
            }
            let n = nodes(&laid).len() as f32;
            println!("{slug} {way}: crossings {} / {}, off along {:.0} across {:.0}, missed {:?} on top {:?} through {:?} collide {:?}", a.crossings, b.crossings, off.0 / n, off.1 / n, a.missed, a.on_top, a.through, a.collide);
            if !(a.missed.is_empty() && a.through.is_empty() && a.collide.is_empty() && a.on_top.len() <= b.on_top.len()) {
                bad.push(format!("{slug} {way}: {a:?}\n   theirs {b:?}"));
            }
            ours += a.crossings;
            theirs += b.crossings;
            far += off.1 / n;
        }
    }
    println!("crossings {ours} against {theirs}; {same_rank} of {count} cards at the same place along; {far:.0} across in all");
    assert!(bad.is_empty(), "{}", bad.join("\n"));
    assert!(ours <= theirs * 13 / 10, "{ours} crossings against {theirs}");
}
