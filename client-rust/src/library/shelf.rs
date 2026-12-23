//! What the library knows without drawing anything: a record, what kind of thing it is, the order
//! it is listed in, and how this device likes the explorer.

use crate::{
    i,
    ide::preview::{self, Kind},
    platform::{load_json, save_json},
    ui::Glyph,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{cmp::Ordering, collections::HashMap};

/// Text past this is not read for a look at it, and a document past the other is a long freeze.
pub const TEXT_MOST: i64 = 1024 * 1024;
const OFFICE_MOST: i64 = 20 * 1024 * 1024;
/// A picture is its own thumbnail, so a big one is not fetched to draw an inch of it.
pub const THUMB_MOST: i64 = 4 * 1024 * 1024;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Record {
    pub id: String,
    pub parent: Option<String>,
    pub folder: bool,
    pub name: String,
    pub mime: String,
    pub size: i64,
    pub created: i64,
    pub updated: i64,
    /// What is in a listed folder. A search does not count.
    pub count: i64,
    /// Where a search found it, from the top.
    pub path: Option<Vec<String>>,
}

pub fn text(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}

impl Record {
    pub fn read(v: &Value) -> Self {
        let n = |key: &str| v[key].as_f64().unwrap_or(0.) as i64;
        Self {
            id: text(&v["id"]),
            parent: v["parentId"].as_str().map(String::from),
            folder: v["kind"] == "folder",
            name: text(&v["name"]),
            mime: text(&v["mimeType"]),
            size: n("size"),
            created: n("createdAt"),
            updated: n("updatedAt"),
            count: n("childCount"),
            path: v["path"].as_array().map(|steps| steps.iter().map(|s| text(&s["name"])).collect()),
        }
    }

    fn ending(&self) -> String {
        match self.name.rfind('.') {
            Some(dot) if dot > 0 => self.name[dot + 1..].to_lowercase(),
            _ => String::new(),
        }
    }

    fn family(&self) -> &str {
        self.mime.split('/').next().unwrap_or_default()
    }

    /// A browser names source files oddly, so the ending has a say too.
    pub fn is_text(&self) -> bool {
        const ENDINGS: &str = "txt md markdown json jsonc yml yaml toml ini env csv tsv log xml html htm css scss js mjs cjs jsx ts tsx py rb go rs java kt swift c h cpp cs php sh bash zsh sql graphql vue svelte";
        let end = self.ending();
        self.mime.starts_with("text/") || ["json", "xml", "javascript", "typescript", "yaml", "x-sh", "toml"].iter().any(|w| self.mime.contains(w)) || (!end.is_empty() && ENDINGS.split(' ').any(|e| e == end))
    }

    pub fn kind(&self) -> String {
        if self.folder {
            return "Folder".into();
        }
        let end = self.ending().to_uppercase();
        let family = self.family();
        let named = |what: &str, bare: String| if end.is_empty() { bare } else { format!("{end} {what}") };
        if self.mime == "application/pdf" {
            "PDF document".into()
        } else if matches!(family, "image" | "video" | "audio") {
            named(family, family[..1].to_uppercase() + &family[1..])
        } else if self.is_text() {
            named("text", "Text".into())
        } else {
            named("file", "File".into())
        }
    }

    pub fn weight(&self) -> String {
        if self.folder { crate::ui::plural(self.count as usize, "item") } else { bytes(self.size) }
    }

    pub fn glyph(&self) -> Glyph {
        let has = |words: &[&str]| words.iter().any(|w| self.mime.contains(w));
        if self.folder {
            i!("folder")
        } else if self.family() == "image" {
            i!("file-image")
        } else if self.family() == "video" {
            i!("file-video-camera")
        } else if self.family() == "audio" {
            i!("file-headphone")
        } else if has(&["zip", "tar", "gzip", "compressed", "7z", "rar"]) {
            i!("file-archive")
        } else if has(&["spreadsheet", "excel", "csv"]) {
            i!("file-spreadsheet")
        } else if has(&["json", "xml", "javascript", "typescript", "x-sh", "html", "css", "yaml"]) {
            i!("file-code")
        } else if self.family() == "text" || self.mime == "application/pdf" {
            i!("file-text")
        } else {
            i!("file")
        }
    }

    pub fn has_thumb(&self) -> bool {
        !self.folder && self.family() == "image" && self.size <= THUMB_MOST
    }

    /// How it is looked at, when it can be.
    pub fn viewer(&self) -> Option<Kind> {
        if self.folder {
            return None;
        }
        match self.family() {
            "image" => return Some(Kind::Image),
            "video" => return Some(Kind::Video),
            "audio" => return Some(Kind::Audio),
            _ if self.mime == "application/pdf" => return Some(Kind::Pdf),
            _ => {}
        }
        match preview::kind(&self.name) {
            kind @ (Kind::Image | Kind::Pdf) => Some(kind),
            Kind::Office => (self.size <= OFFICE_MOST).then_some(Kind::Office),
            _ if self.size > TEXT_MOST => None,
            kind @ (Kind::Csv | Kind::Markdown | Kind::Html) => Some(kind),
            _ => self.is_text().then_some(Kind::Text),
        }
    }

    pub fn where_it_is(&self) -> String {
        self.path.as_ref().filter(|p| !p.is_empty()).map_or("Library".into(), |p| p.join(" / "))
    }
}

pub fn bytes(n: i64) -> String {
    if n < 1024 {
        return format!("{n} B");
    }
    let (mut value, mut unit) = (n as f64 / 1024., 0);
    while value >= 1024. && unit < 2 {
        value /= 1024.;
        unit += 1;
    }
    let unit = ["KB", "MB", "GB"][unit];
    if value < 10. { format!("{value:.1} {unit}") } else { format!("{value:.0} {unit}") }
}

/// Names as a person counts them: "2" before "10", and capitals beside their small letters.
pub fn natural(a: &str, b: &str) -> Ordering {
    let (a, b) = (a.to_lowercase(), b.to_lowercase());
    let (mut x, mut y) = (a.chars().peekable(), b.chars().peekable());
    loop {
        let (Some(p), Some(q)) = (x.peek().copied(), y.peek().copied()) else { return x.peek().is_some().cmp(&y.peek().is_some()) };
        let order = if p.is_ascii_digit() && q.is_ascii_digit() {
            let number = |it: &mut std::iter::Peekable<std::str::Chars>| {
                let mut digits = String::new();
                while let Some(d) = it.next_if(char::is_ascii_digit) {
                    digits.push(d);
                }
                digits.trim_start_matches('0').to_string()
            };
            let (m, n) = (number(&mut x), number(&mut y));
            m.len().cmp(&n.len()).then(m.cmp(&n))
        } else {
            x.next();
            y.next();
            p.cmp(&q)
        };
        if order.is_ne() {
            return order;
        }
    }
}

// ---- how it is drawn here ----

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Sort {
    Name,
    UpdatedAt,
    Size,
    Kind,
}

pub const SORTS: [(Sort, &str); 4] = [(Sort::Name, "Name"), (Sort::UpdatedAt, "Date modified"), (Sort::Size, "Size"), (Sort::Kind, "Kind")];

/// A column of the list after the name.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Column {
    Location,
    Modified,
    Kind,
    Size,
}

impl Column {
    pub fn label(self) -> &'static str {
        ["Location", "Modified", "Kind", "Size"][self as usize]
    }
    pub fn sort(self) -> Option<Sort> {
        [None, Some(Sort::UpdatedAt), Some(Sort::Kind), Some(Sort::Size)][self as usize]
    }
    /// Below this width of the list it is left out, so the name keeps its room.
    pub fn least(self) -> f32 {
        [420., 480., 600., 0.][self as usize]
    }
}

pub const TILES: std::ops::RangeInclusive<f32> = 72. ..=280.;
pub const TILE_STEP: f32 = 8.;
pub const COLUMN: std::ops::RangeInclusive<f32> = 64. ..=480.;
pub const TREE: std::ops::RangeInclusive<f32> = 140. ..=480.;
pub const INFO: std::ops::RangeInclusive<f32> = 220. ..=1600.;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Columns {
    pub updated_at: bool,
    pub kind: bool,
    pub size: bool,
}

impl Default for Columns {
    fn default() -> Self {
        Self { updated_at: true, kind: true, size: true }
    }
}

impl Columns {
    pub fn turn(&mut self, column: Column) {
        let on = match column {
            Column::Modified => &mut self.updated_at,
            Column::Kind => &mut self.kind,
            Column::Size => &mut self.size,
            Column::Location => return,
        };
        *on = !*on;
    }
    pub fn has(&self, column: Column) -> bool {
        match column {
            Column::Modified => self.updated_at,
            Column::Kind => self.kind,
            Column::Size => self.size,
            Column::Location => false,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Widths {
    pub location: f32,
    pub updated_at: f32,
    pub kind: f32,
    pub size: f32,
}

impl Default for Widths {
    fn default() -> Self {
        Self { location: 200., updated_at: 150., kind: 120., size: 88. }
    }
}

impl Widths {
    pub fn of(&mut self, column: Column) -> &mut f32 {
        match column {
            Column::Location => &mut self.location,
            Column::Modified => &mut self.updated_at,
            Column::Kind => &mut self.kind,
            Column::Size => &mut self.size,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Look {
    pub view: String,
    pub sort: Sort,
    pub desc: bool,
    pub folders_first: bool,
    pub tree: bool,
    pub info: bool,
    pub tree_width: f32,
    pub info_width: f32,
    pub grid_size: f32,
    pub grid_labels: bool,
    pub crop_thumbs: bool,
    pub list_thumbs: bool,
    pub columns: Columns,
    pub column_widths: Widths,
}

impl Default for Look {
    fn default() -> Self {
        Self {
            view: "list".into(),
            sort: Sort::Name,
            desc: false,
            folders_first: true,
            tree: true,
            info: true,
            tree_width: 208.,
            info_width: 380.,
            grid_size: 120.,
            grid_labels: true,
            crop_thumbs: true,
            list_thumbs: false,
            columns: Columns::default(),
            column_widths: Widths::default(),
        }
    }
}

const LOOK: &str = "daedalus.files.explorer";

impl Look {
    pub fn load() -> Self {
        load_json::<Self>(LOOK).unwrap_or_default().fitted()
    }
    pub fn save(&self) {
        save_json(LOOK, self);
    }
    pub fn grid(&self) -> bool {
        self.view == "grid"
    }
    /// Whatever was kept or dragged, within what can be drawn.
    pub fn fitted(mut self) -> Self {
        let fit = |n: &mut f32, range: &std::ops::RangeInclusive<f32>| *n = n.round().clamp(*range.start(), *range.end());
        fit(&mut self.tree_width, &TREE);
        fit(&mut self.info_width, &INFO);
        fit(&mut self.grid_size, &TILES);
        for column in [Column::Location, Column::Modified, Column::Kind, Column::Size] {
            fit(self.column_widths.of(column), &COLUMN);
        }
        self
    }
}

pub fn sorted(mut items: Vec<Record>, look: &Look) -> Vec<Record> {
    items.sort_by(|a, b| {
        if look.folders_first && a.folder != b.folder {
            return b.folder.cmp(&a.folder);
        }
        let names = natural(&a.name, &b.name);
        let order = match look.sort {
            Sort::Name => names,
            Sort::Kind => a.kind().to_lowercase().cmp(&b.kind().to_lowercase()),
            // A folder is weighed by how much is in it, which no file is, so the two never mix.
            Sort::Size => (!a.folder, if a.folder { a.count } else { a.size }).cmp(&(!b.folder, if b.folder { b.count } else { b.size })),
            Sort::UpdatedAt => a.updated.cmp(&b.updated),
        }
        .then(names);
        if look.desc { order.reverse() } else { order }
    });
    items
}

// ---- where the reader has been ----

/// Folders by id; nothing is the top.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Way {
    pub here: Option<String>,
    pub back: Vec<Option<String>>,
    pub on: Vec<Option<String>>,
}

impl Way {
    pub fn go(&mut self, to: Option<String>) {
        if to != self.here {
            self.back.push(std::mem::replace(&mut self.here, to));
            self.on.clear();
        }
    }
    pub fn step(&mut self, forward: bool) {
        let (from, to) = if forward { (&mut self.on, &mut self.back) } else { (&mut self.back, &mut self.on) };
        if let Some(next) = from.pop() {
            to.push(std::mem::replace(&mut self.here, next));
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Folder {
    pub id: String,
    pub parent: Option<String>,
    pub name: String,
}

pub fn folders(answer: &Value) -> Vec<Folder> {
    let mut out: Vec<Folder> = answer["folders"].as_array().into_iter().flatten().map(|f| Folder { id: text(&f["id"]), parent: f["parentId"].as_str().map(String::from), name: text(&f["name"]) }).collect();
    out.sort_by(|a, b| natural(&a.name, &b.name));
    out
}

/// The folders above this one, nearest first.
pub fn above(folders: &[Folder], id: &str) -> Vec<String> {
    let parents: HashMap<&str, Option<&str>> = folders.iter().map(|f| (f.id.as_str(), f.parent.as_deref())).collect();
    let mut out: Vec<String> = Vec::new();
    let mut at = parents.get(id).copied().flatten();
    while let Some(parent) = at.filter(|p| !out.iter().any(|o| o == p)) {
        out.push(parent.into());
        at = parents.get(parent).copied().flatten();
    }
    out
}

/// The row a few quickly typed letters lead to. One letter again and again goes round its names.
pub fn typed(names: &[String], at: Option<usize>, letters: &str) -> Option<usize> {
    let first = letters.chars().next()?;
    let one = letters.chars().all(|c| c == first);
    let needle = if one { first.to_string() } else { letters.to_string() };
    let start = if one { at.map_or(0, |n| n + 1) } else { at.unwrap_or(0) };
    (start..names.len()).chain(0..start.min(names.len())).find(|n| names[*n].to_lowercase().starts_with(&needle))
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    fn file(name: &str, mime: &str, size: i64) -> Record {
        Record { id: name.into(), name: name.into(), mime: mime.into(), size, ..Default::default() }
    }
    fn names(items: &[Record]) -> Vec<&str> {
        items.iter().map(|r| r.name.as_str()).collect()
    }

    #[test]
    fn names_are_counted_and_folders_stand_first() {
        let folder = Record { folder: true, count: 3, ..file("zoo", "inode/directory", 0) };
        let items = vec![file("b10.txt", "text/plain", 5), file("B2.txt", "text/plain", 9), folder, file("a.png", "image/png", 7)];
        assert_eq!(names(&sorted(items.clone(), &Look::default())), ["zoo", "a.png", "B2.txt", "b10.txt"]);
        let look = Look { sort: Sort::Size, desc: true, folders_first: false, ..Look::default() };
        assert_eq!(names(&sorted(items, &look)), ["B2.txt", "a.png", "b10.txt", "zoo"]);
        assert_eq!(natural("file 007", "file 7"), Ordering::Equal);
        assert_eq!(natural("a", "ab"), Ordering::Less);
    }

    #[test]
    fn a_kind_is_said_and_looked_at_by_type_then_by_ending() {
        let kinds = [file("a.png", "image/png", 1), file("a.pdf", "application/pdf", 1), file("x.ts", "video/mp2t", 1), file("a.rs", "", 1), file("song", "audio/mpeg", 1), file("a.bin", "application/octet-stream", 1), file("Makefile", "", 1)].map(|r| r.kind());
        assert_eq!(kinds, ["PNG image", "PDF document", "TS video", "RS text", "Audio", "BIN file", "File"]);
        assert_eq!(file("a.docx", "", OFFICE_MOST + 1).viewer(), None);
        assert_eq!(file("a.md", "", 10).viewer(), Some(Kind::Markdown));
        assert_eq!(file("a.log", "", TEXT_MOST + 1).viewer(), None);
        assert_eq!(file("a.bin", "", 1).viewer(), None);
        assert_eq!(bytes(1536), "1.5 KB");
        assert_eq!(bytes(20 * 1024 * 1024), "20 MB");
    }

    #[test]
    fn back_and_forward_walk_where_the_reader_was() {
        let mut way = Way::default();
        way.go(Some("a".into()));
        way.go(Some("b".into()));
        way.go(Some("b".into()));
        way.step(false);
        way.step(false);
        assert_eq!((way.here.clone(), way.on.len()), (None, 2));
        way.step(false);
        way.step(true);
        assert_eq!(way.here.as_deref(), Some("a"));
        way.go(None);
        assert!(way.on.is_empty() && way.back.len() == 2);
    }

    #[test]
    fn letters_lead_to_a_name() {
        let names = ["apple", "Avocado", "banana", "axe"].map(String::from);
        assert_eq!(typed(&names, Some(0), "a"), Some(1));
        assert_eq!(typed(&names, Some(3), "aa"), Some(0));
        assert_eq!(typed(&names, Some(0), "ax"), Some(3));
        assert_eq!(typed(&names, None, "z"), None);
    }

    #[test]
    fn a_loop_of_folders_ends() {
        let f = |id: &str, parent: Option<&str>| Folder { id: id.into(), parent: parent.map(Into::into), name: id.into() };
        assert_eq!(above(&[f("a", None), f("b", Some("a")), f("c", Some("b"))], "c"), ["b", "a"]);
        assert_eq!(above(&[f("a", Some("b")), f("b", Some("a"))], "a"), ["b", "a"]);
    }

    #[test]
    fn a_look_kept_by_another_build_is_brought_within_bounds() {
        let look: Look = serde_json::from_str(r#"{"view":"grid","sort":"updatedAt","gridSize":9000,"columns":{"kind":false},"columnWidths":{"size":1}}"#).unwrap();
        let look = look.fitted();
        assert_eq!((look.grid(), look.sort, look.grid_size, look.column_widths.size), (true, Sort::UpdatedAt, 280., 64.));
        assert!(!look.columns.kind && look.columns.size);
    }
}
