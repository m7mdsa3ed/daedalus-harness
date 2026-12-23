//! Documents that are zips of XML, and the plain tables beside them, read into what can be drawn:
//! Word as prose and pictures, Excel as a grid that keeps its fonts, fills and merges, PowerPoint as
//! boxes on a slide. The older formats are not zips and are not read. Charts, conditional formats
//! and the colours Excel keeps by number are left out, as the web client leaves them out.

use roxmltree::{Document, Node};
use std::collections::{BTreeMap, HashMap, HashSet};

// ---- the zip ----

pub struct Zip<'a> {
    bytes: &'a [u8],
    /// Name to where it starts, how long it is packed, and how it is packed.
    held: HashMap<String, (usize, usize, u16)>,
}

const MOST: usize = 64 * 1024 * 1024;

impl<'a> Zip<'a> {
    pub fn open(bytes: &'a [u8]) -> Option<Self> {
        let u16_at = |at: usize| bytes.get(at..at + 2).map(|b| u16::from_le_bytes([b[0], b[1]]));
        let u32_at = |at: usize| bytes.get(at..at + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize);
        let end = bytes.windows(4).rposition(|w| w == b"PK\x05\x06")?;
        let mut at = u32_at(end + 16)?;
        let mut held = HashMap::new();
        for _ in 0..u16_at(end + 10)? {
            if bytes.get(at..at + 4)? != b"PK\x01\x02" {
                break;
            }
            let (kind, packed, names, extra, said, local) = (u16_at(at + 10)?, u32_at(at + 20)?, u16_at(at + 28)? as usize, u16_at(at + 30)? as usize, u16_at(at + 32)? as usize, u32_at(at + 42)?);
            let name = String::from_utf8_lossy(bytes.get(at + 46..at + 46 + names)?).into_owned();
            let from = local + 30 + u16_at(local + 26)? as usize + u16_at(local + 28)? as usize;
            held.insert(name, (from, packed, kind));
            at += 46 + names + extra + said;
        }
        Some(Self { bytes, held })
    }

    pub fn read(&self, name: &str) -> Option<Vec<u8>> {
        let (from, packed, kind) = *self.held.get(name.trim_start_matches('/'))?;
        let body = self.bytes.get(from..from.checked_add(packed)?)?;
        match kind {
            0 => Some(body.to_vec()),
            8 => miniz_oxide::inflate::decompress_to_vec_with_limit(body, MOST).ok(),
            _ => None,
        }
    }

    fn text(&self, name: &str) -> Option<String> {
        String::from_utf8(self.read(name)?).ok()
    }

    /// What a part's ids stand for, as names in the zip or addresses outside it.
    fn links(&self, part: &str) -> HashMap<String, String> {
        let (dir, file) = part.rsplit_once('/').unwrap_or(("", part));
        let Some(text) = self.text(&format!("{dir}/_rels/{file}.rels")) else { return HashMap::new() };
        let Ok(doc) = Document::parse(&text) else { return HashMap::new() };
        all(doc.root_element(), "Relationship")
            .filter_map(|r| {
                let target = r.attribute("Target")?;
                let target = if r.attribute("TargetMode") == Some("External") { target.into() } else { settle(dir, target) };
                Some((r.attribute("Id")?.to_string(), target))
            })
            .collect()
    }
}

/// `../media/a.png` seen from `ppt/slides`.
fn settle(dir: &str, target: &str) -> String {
    if let Some(whole) = target.strip_prefix('/') {
        return whole.into();
    }
    let mut parts: Vec<&str> = dir.split('/').filter(|p| !p.is_empty()).collect();
    for part in target.split('/') {
        match part {
            ".." => {
                parts.pop();
            }
            "." | "" => {}
            _ => parts.push(part),
        }
    }
    parts.join("/")
}

/// By local name: which prefix a file gave a namespace says nothing.
fn all<'a, 'i: 'a>(node: Node<'a, 'i>, name: &'static str) -> impl Iterator<Item = Node<'a, 'i>> {
    node.descendants().filter(move |n| n.tag_name().name() == name)
}
fn one<'a, 'i>(node: Node<'a, 'i>, name: &str) -> Option<Node<'a, 'i>> {
    node.children().find(|n| n.tag_name().name() == name)
}
fn attr<'a>(node: Node<'a, '_>, name: &str) -> Option<&'a str> {
    node.attributes().find(|a| a.name() == name).map(|a| a.value())
}
fn number(node: Node, name: &str) -> Option<f32> {
    attr(node, name)?.parse().ok()
}
/// A switch that is on by being there, unless it says otherwise.
fn on(node: Option<Node>, name: &str) -> bool {
    node.and_then(|n| one(n, name)).is_some_and(|n| !matches!(attr(n, "val"), Some("0" | "false" | "none")))
}

// ---- Word ----

#[derive(Debug, PartialEq)]
pub enum Piece {
    Prose(String),
    Picture(Vec<u8>),
}

pub fn word(bytes: &[u8]) -> Option<Vec<Piece>> {
    const PART: &str = "word/document.xml";
    let zip = Zip::open(bytes)?;
    let text = zip.text(PART)?;
    let doc = Document::parse(&text).ok()?;
    let mut w = Word { links: zip.links(PART), bullets: bullets(&zip), zip, out: Vec::new(), prose: String::new() };
    w.blocks(one(doc.root_element(), "body")?);
    w.settle();
    Some(w.out)
}

struct Word<'a> {
    zip: Zip<'a>,
    links: HashMap<String, String>,
    /// Which lists are dots; the rest are numbers.
    bullets: HashSet<(String, String)>,
    out: Vec<Piece>,
    prose: String,
}

fn bullets(zip: &Zip) -> HashSet<(String, String)> {
    let Some(text) = zip.text("word/numbering.xml") else { return HashSet::new() };
    let Ok(doc) = Document::parse(&text) else { return HashSet::new() };
    let root = doc.root_element();
    let shapes: HashMap<&str, Vec<&str>> = all(root, "abstractNum")
        .filter_map(|a| Some((attr(a, "abstractNumId")?, all(a, "lvl").filter(|l| one(*l, "numFmt").and_then(|f| attr(f, "val")) == Some("bullet")).filter_map(|l| attr(l, "ilvl")).collect())))
        .collect();
    all(root, "num")
        .filter_map(|n| Some((attr(n, "numId")?, shapes.get(attr(one(n, "abstractNumId")?, "val")?)?)))
        .flat_map(|(id, levels)| levels.iter().map(move |l| (id.to_string(), l.to_string())))
        .collect()
}

fn escaped(text: &str) -> String {
    text.chars().flat_map(|ch| matches!(ch, '\\' | '`' | '*' | '_' | '[' | ']' | '<' | '>' | '#' | '|' | '~').then_some('\\').into_iter().chain([ch])).collect()
}

impl Word<'_> {
    fn settle(&mut self) {
        let prose = std::mem::take(&mut self.prose);
        if !prose.trim().is_empty() {
            self.out.push(Piece::Prose(prose.trim().into()));
        }
    }

    fn blocks(&mut self, body: Node) {
        for node in body.children() {
            match node.tag_name().name() {
                "p" => self.paragraph(node),
                "tbl" => self.table(node),
                "sdt" => {
                    if let Some(inner) = one(node, "sdtContent") {
                        self.blocks(inner);
                    }
                }
                _ => {}
            }
        }
    }

    fn paragraph(&mut self, p: Node) {
        let look = one(p, "pPr");
        let style = look.and_then(|l| one(l, "pStyle")).and_then(|s| attr(s, "val")).unwrap_or_default().to_lowercase();
        let words = self.runs(p);
        let list = look.and_then(|l| one(l, "numPr")).and_then(|n| Some((attr(one(n, "numId")?, "val")?.to_string(), one(n, "ilvl").and_then(|l| attr(l, "val")).unwrap_or("0").to_string())));
        let level = style.strip_prefix("heading").and_then(|n| n.trim().parse::<usize>().ok()).or((style == "title").then_some(1));
        if !words.trim().is_empty() {
            match (level, list) {
                (Some(level), _) => self.prose += &format!("\n\n{} {}\n\n", "#".repeat(level.clamp(1, 6)), words.replace('\n', " ")),
                (None, Some(place)) => {
                    let deep = place.1.parse::<usize>().unwrap_or(0).min(8);
                    self.prose += &format!("{}{} {words}\n", "    ".repeat(deep), if self.bullets.contains(&place) { "-" } else { "1." });
                }
                _ => self.prose += &format!("\n\n{}\n\n", words.replace('\n', "  \n")),
            }
        }
        let pictures: Vec<Vec<u8>> = all(p, "blip").filter_map(|b| self.zip.read(self.links.get(attr(b, "embed")?)?)).collect();
        if !pictures.is_empty() {
            self.settle();
            self.out.extend(pictures.into_iter().map(Piece::Picture));
        }
    }

    fn runs(&self, node: Node) -> String {
        let mut out = String::new();
        for child in node.children() {
            match child.tag_name().name() {
                "r" => {
                    let look = one(child, "rPr");
                    let words: String = child
                        .children()
                        .map(|n| match n.tag_name().name() {
                            "t" => escaped(n.text().unwrap_or_default()),
                            "tab" => "    ".into(),
                            "br" | "cr" => "\n".into(),
                            _ => String::new(),
                        })
                        .collect();
                    let bare = words.trim();
                    if bare.is_empty() {
                        out += &words;
                        continue;
                    }
                    let marks = format!("{}{}{}", if on(look, "b") { "**" } else { "" }, if on(look, "i") { "*" } else { "" }, if on(look, "strike") { "~~" } else { "" });
                    let back: String = marks.chars().rev().collect();
                    // A mark has to touch the word it is about.
                    let lead = &words[..words.len() - words.trim_start().len()];
                    let tail = &words[words.trim_end().len()..];
                    out += &format!("{lead}{marks}{bare}{back}{tail}");
                }
                "hyperlink" => {
                    let words = self.runs(child);
                    out += &match attr(child, "id").and_then(|id| self.links.get(id)) {
                        Some(to) if !words.trim().is_empty() => format!("[{words}](<{to}>)"),
                        _ => words,
                    };
                }
                "ins" | "smartTag" | "sdt" | "sdtContent" => out += &self.runs(child),
                _ => {}
            }
        }
        // Two bold runs side by side are one.
        out.replace("****", "").replace("~~~~", "")
    }

    fn table(&mut self, table: Node) {
        let rows: Vec<Vec<String>> = table
            .children()
            .filter(|n| n.tag_name().name() == "tr")
            .map(|r| r.children().filter(|n| n.tag_name().name() == "tc").map(|c| all(c, "p").map(|p| self.runs(p).replace('\n', " ")).filter(|t| !t.trim().is_empty()).collect::<Vec<_>>().join("<br>")).collect())
            .collect();
        let wide = rows.iter().map(Vec::len).max().unwrap_or(0);
        if wide == 0 {
            return;
        }
        self.prose += "\n\n";
        for (n, row) in rows.iter().enumerate() {
            let cells: Vec<&str> = (0..wide).map(|c| row.get(c).map_or("", String::as_str)).collect();
            self.prose += &format!("| {} |\n", cells.join(" | "));
            if n == 0 {
                self.prose += &format!("|{}\n", " --- |".repeat(wide));
            }
        }
        self.prose += "\n";
    }
}

// ---- Excel ----

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum Side {
    #[default]
    Left,
    Middle,
    Right,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Style {
    pub bold: bool,
    pub italic: bool,
    pub underline: bool,
    pub points: Option<f32>,
    /// `0xrrggbb`
    pub ink: Option<u32>,
    pub fill: Option<u32>,
    pub side: Option<Side>,
    pub wrap: bool,
    dated: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Cell {
    pub text: String,
    pub formula: Option<String>,
    pub number: bool,
    pub style: Style,
    /// How many rows and columns it covers.
    pub span: (usize, usize),
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Sheet {
    pub name: String,
    /// In pixels; a hidden one is nothing wide.
    pub columns: Vec<f32>,
    pub rows: Vec<f32>,
    pub cells: BTreeMap<(usize, usize), Cell>,
    pub clipped: bool,
}

const ROWS: usize = 1_000;
const COLUMNS: usize = 80;

/// `B12`, counted from nothing: row 11, column 1.
fn place(name: &str) -> Option<(usize, usize)> {
    let split = name.find(|c: char| c.is_ascii_digit())?;
    let column = name[..split].bytes().try_fold(0usize, |n, b| b.is_ascii_uppercase().then(|| n * 26 + (b - b'A') as usize + 1))?;
    Some((name[split..].parse::<usize>().ok()?.checked_sub(1)?, column.checked_sub(1)?))
}

fn colour(node: Option<Node>) -> Option<u32> {
    let argb = attr(node?, "rgb")?;
    u32::from_str_radix(argb.get(argb.len().checked_sub(6)?..)?, 16).ok()
}

fn styles(zip: &Zip) -> Vec<Style> {
    let Some(text) = zip.text("xl/styles.xml") else { return Vec::new() };
    let Ok(doc) = Document::parse(&text) else { return Vec::new() };
    let root = doc.root_element();
    let list = |name: &str| one(root, name).map(|n| n.children().filter(Node::is_element).collect::<Vec<_>>()).unwrap_or_default();
    let (fonts, fills) = (list("fonts"), list("fills"));
    let dated: HashSet<&str> = list("numFmts")
        .into_iter()
        .filter(|f| {
            let code = attr(*f, "formatCode").unwrap_or_default().to_lowercase();
            // The words in quotes and brackets are not the pattern.
            let plain: String = code.split('"').step_by(2).collect::<String>().split('[').map(|p| p.split_once(']').map_or(p, |(_, rest)| rest)).collect();
            plain.contains(['y', 'd', 'h']) || plain.contains("mm")
        })
        .filter_map(|f| attr(f, "numFmtId"))
        .collect();
    list("cellXfs")
        .into_iter()
        .map(|x| {
            let pick = |list: &[Node<'_, '_>], key: &str| attr(x, key).and_then(|n| n.parse::<usize>().ok()).and_then(|n| list.get(n).copied().map(|n| n.id()));
            let font = pick(&fonts, "fontId").and_then(|id| doc.get_node(id));
            let fill = pick(&fills, "fillId").and_then(|id| doc.get_node(id)).and_then(|f| one(f, "patternFill")).filter(|p| attr(*p, "patternType") == Some("solid"));
            let set = one(x, "alignment");
            let format = attr(x, "numFmtId").unwrap_or("0");
            Style {
                bold: on(font, "b"),
                italic: on(font, "i"),
                underline: on(font, "u"),
                points: font.and_then(|f| number(one(f, "sz")?, "val")),
                ink: colour(font.and_then(|f| one(f, "color"))),
                fill: colour(fill.and_then(|p| one(p, "fgColor"))),
                side: match set.and_then(|a| attr(a, "horizontal")) {
                    Some("center" | "centerContinuous") => Some(Side::Middle),
                    Some("right") => Some(Side::Right),
                    Some("left") => Some(Side::Left),
                    _ => None,
                },
                wrap: set.and_then(|a| attr(a, "wrapText")).is_some_and(|w| w == "1" || w == "true"),
                dated: dated.contains(format) || matches!(format.parse::<u32>(), Ok(14..=22 | 45..=47)),
            }
        })
        .collect()
}

/// Excel counts days from the last of 1899, so that its imaginary 29 February 1900 comes out even.
fn day(serial: f64) -> Option<String> {
    let at = chrono::NaiveDate::from_ymd_opt(1899, 12, 30)?.and_hms_opt(0, 0, 0)? + chrono::TimeDelta::try_seconds((serial * 86_400.).round() as i64)?;
    let pattern = if serial < 1. { "%H:%M" } else if serial.fract() == 0. { "%Y-%m-%d" } else { "%Y-%m-%d %H:%M" };
    Some(at.format(pattern).to_string())
}

pub fn excel(bytes: &[u8]) -> Option<Vec<Sheet>> {
    const PART: &str = "xl/workbook.xml";
    let zip = Zip::open(bytes)?;
    let book = zip.text(PART)?;
    let book = Document::parse(&book).ok()?;
    let words: Vec<String> = zip
        .text("xl/sharedStrings.xml")
        .and_then(|text| Some(all(Document::parse(&text).ok()?.root_element(), "si").map(|s| all(s, "t").filter(|t| t.ancestors().all(|a| a.tag_name().name() != "rPh")).filter_map(|t| t.text()).collect()).collect()))
        .unwrap_or_default();
    let (links, styles) = (zip.links(PART), styles(&zip));
    let sheets = all(book.root_element(), "sheet")
        .filter(|s| attr(*s, "state").is_none_or(|s| s == "visible"))
        .filter_map(|s| {
            let text = zip.text(links.get(attr(s, "id")?)?)?;
            Some(sheet(attr(s, "name").unwrap_or("Sheet").into(), Document::parse(&text).ok()?.root_element(), &words, &styles))
        })
        .collect();
    Some(sheets)
}

fn sheet(name: String, root: Node, words: &[String], styles: &[Style]) -> Sheet {
    let mut out = Sheet { name, ..Default::default() };
    let base = one(root, "sheetFormatPr");
    let (mut tall, mut wide) = (0, 0);
    let mut heights = BTreeMap::new();
    for (n, row) in all(root, "row").enumerate() {
        let at = attr(row, "r").and_then(|r| r.parse::<usize>().ok()).map_or(n, |r| r.saturating_sub(1));
        tall = tall.max(at + 1);
        if at >= ROWS {
            continue;
        }
        let shut = attr(row, "hidden") == Some("1");
        heights.insert(at, if shut { 0. } else { number(row, "ht").unwrap_or(15.) * 1.33 });
        for (n, c) in row.children().filter(|n| n.tag_name().name() == "c").enumerate() {
            let (_, column) = attr(c, "r").and_then(place).unwrap_or((at, n));
            wide = wide.max(column + 1);
            if column >= COLUMNS {
                continue;
            }
            let style = attr(c, "s").and_then(|s| s.parse::<usize>().ok()).and_then(|s| styles.get(s)).cloned().unwrap_or_default();
            let said = one(c, "v").and_then(|v| v.text()).unwrap_or_default();
            let kind = attr(c, "t").unwrap_or("n");
            let text = match kind {
                "s" => said.parse::<usize>().ok().and_then(|n| words.get(n)).cloned().unwrap_or_default(),
                "inlineStr" => all(c, "t").filter_map(|t| t.text()).collect(),
                "b" => if said == "1" { "TRUE" } else { "FALSE" }.into(),
                "n" if style.dated => said.parse().ok().and_then(day).unwrap_or_else(|| said.into()),
                _ => said.into(),
            };
            let formula = one(c, "f").and_then(|f| f.text()).map(Into::into);
            out.cells.insert((at, column), Cell { number: kind == "n" && !text.is_empty() && !style.dated, text, formula, style, span: (1, 1) });
        }
    }
    let merges: Vec<_> = all(root, "mergeCell").filter_map(|m| attr(m, "ref")?.split_once(':').and_then(|(a, b)| Some((place(a)?, place(b)?)))).collect();
    for (from, to) in merges {
        wide = wide.max(to.1 + 1);
        out.cells.retain(|at, _| *at == from || !(from.0..=to.0).contains(&at.0) || !(from.1..=to.1).contains(&at.1));
        if from.0 < ROWS && from.1 < COLUMNS {
            out.cells.entry(from).or_default().span = (to.0 - from.0 + 1, to.1 - from.1 + 1);
        }
    }
    out.clipped = tall > ROWS || wide > COLUMNS;
    let usual = base.and_then(|b| number(b, "defaultColWidth")).unwrap_or(8.43);
    out.columns = vec![(usual * 7. + 5.).round(); wide.min(COLUMNS)];
    for col in all(root, "col") {
        let (Some(from), Some(to)) = (number(col, "min"), number(col, "max")) else { continue };
        let width = if attr(col, "hidden") == Some("1") { 0. } else { (number(col, "width").unwrap_or(usual) * 7. + 5.).round() };
        let end = (to as usize).min(out.columns.len());
        out.columns.iter_mut().take(end).skip((from as usize).saturating_sub(1)).for_each(|c| *c = width);
    }
    let usual = base.and_then(|b| number(b, "defaultRowHeight")).unwrap_or(15.) * 1.33;
    out.rows = (0..tall.min(ROWS)).map(|n| heights.get(&n).copied().unwrap_or(usual)).collect();
    out
}

// ---- PowerPoint ----

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Run {
    pub text: String,
    pub bold: bool,
    pub italic: bool,
    pub ink: Option<u32>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Line {
    pub runs: Vec<Run>,
    pub points: f32,
    pub side: Side,
    pub bullet: bool,
    pub level: usize,
}

/// One thing on a slide. Its place is in parts of the slide's own width and height.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Block {
    pub at: [f32; 4],
    pub fill: Option<u32>,
    pub line: Option<u32>,
    pub words: Vec<Line>,
    /// Where the words stand in it, top to bottom.
    pub stand: Side,
    pub picture: Option<Vec<u8>>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Slide {
    pub ground: Option<u32>,
    pub blocks: Vec<Block>,
}

pub struct Deck {
    /// In points.
    pub size: (f32, f32),
    pub slides: Vec<Slide>,
}

/// Lengths in these files are in 12700ths of a point.
const POINT: f32 = 12_700.;

struct Look<'a> {
    size: (f32, f32),
    theme: &'a HashMap<String, u32>,
    links: &'a HashMap<String, String>,
    zip: &'a Zip<'a>,
}

impl Look<'_> {
    fn colour(&self, node: Node) -> Option<u32> {
        let fill = one(node, "solidFill")?;
        if let Some(rgb) = one(fill, "srgbClr") {
            return u32::from_str_radix(attr(rgb, "val")?, 16).ok();
        }
        let name = attr(one(fill, "schemeClr")?, "val")?;
        self.theme.get(match name {
            "tx1" => "dk1",
            "tx2" => "dk2",
            "bg1" => "lt1",
            "bg2" => "lt2",
            other => other,
        }).copied()
    }
}

/// A way from a group's own measure to the slide's.
#[derive(Clone, Copy)]
struct Within {
    scale: (f32, f32),
    shift: (f32, f32),
}

/// Left, top, width and height, as the file has them.
fn frame(node: Node) -> Option<[f32; 4]> {
    let x = all(node, "xfrm").next()?;
    let (off, ext) = (one(x, "off")?, one(x, "ext")?);
    Some([number(off, "x")?, number(off, "y")?, number(ext, "cx")?, number(ext, "cy")?])
}

/// What sort of a place a shape takes on its layout.
fn seat<'a>(node: Node<'a, '_>) -> Option<(&'a str, &'a str)> {
    let ph = all(one(node, "nvSpPr").or_else(|| one(node, "nvPicPr"))?, "ph").next()?;
    Some((attr(ph, "type").unwrap_or("body"), attr(ph, "idx").unwrap_or("0")))
}

pub fn slides(bytes: &[u8]) -> Option<Deck> {
    const PART: &str = "ppt/presentation.xml";
    let zip = Zip::open(bytes)?;
    let text = zip.text(PART)?;
    let doc = Document::parse(&text).ok()?;
    let page = all(doc.root_element(), "sldSz").next();
    let size = (page.and_then(|s| number(s, "cx")).unwrap_or(12_192_000.), page.and_then(|s| number(s, "cy")).unwrap_or(6_858_000.));
    let links = zip.links(PART);
    let theme = links.values().find(|t| t.contains("/theme/")).and_then(|t| zip.text(t)).map(|t| theme(&t)).unwrap_or_default();
    let slides = all(doc.root_element(), "sldId").filter_map(|s| slide(&zip, links.get(s.attributes().find(|a| a.name() == "id" && a.namespace().is_some())?.value())?, size, &theme)).collect();
    Some(Deck { size: (size.0 / POINT, size.1 / POINT), slides })
}

fn theme(text: &str) -> HashMap<String, u32> {
    let Ok(doc) = Document::parse(text) else { return HashMap::new() };
    let Some(scheme) = all(doc.root_element(), "clrScheme").next() else { return HashMap::new() };
    scheme
        .children()
        .filter(Node::is_element)
        .filter_map(|c| {
            let said = c.children().find(Node::is_element)?;
            Some((c.tag_name().name().to_string(), u32::from_str_radix(attr(said, "lastClr").or_else(|| attr(said, "val"))?, 16).ok()?))
        })
        .collect()
}

fn slide(zip: &Zip, part: &str, size: (f32, f32), theme: &HashMap<String, u32>) -> Option<Slide> {
    let text = zip.text(part)?;
    let doc = Document::parse(&text).ok()?;
    let links = zip.links(part);
    let look = Look { size, theme, links: &links, zip };
    // Where a layout, and the master behind it, put what the slide only names.
    let mut seats: Vec<(String, String, [f32; 4])> = Vec::new();
    let mut ground = None;
    let mut next = links.values().find(|t| t.contains("/slideLayouts/")).cloned();
    while let Some(part) = next.take().filter(|_| seats.len() < 400) {
        let Some(text) = zip.text(&part) else { break };
        let Ok(doc) = Document::parse(&text) else { break };
        seats.extend(all(doc.root_element(), "sp").filter_map(|s| seat(s).zip(frame(s)).map(|((kind, idx), at)| (kind.into(), idx.into(), at))));
        ground = ground.or_else(|| all(doc.root_element(), "bgPr").next().and_then(|b| look.colour(b)));
        next = zip.links(&part).into_values().find(|t| t.contains("/slideMasters/") && !part.contains("/slideMasters/"));
    }
    let tree = all(doc.root_element(), "spTree").next()?;
    let mut out = Slide { ground: all(doc.root_element(), "bgPr").next().and_then(|b| look.colour(b)).or(ground), blocks: Vec::new() };
    shapes(tree, Within { scale: (1., 1.), shift: (0., 0.) }, &look, &seats, &mut out.blocks);
    Some(out)
}

fn shapes(tree: Node, within: Within, look: &Look, seats: &[(String, String, [f32; 4])], out: &mut Vec<Block>) {
    for node in tree.children() {
        let kind = node.tag_name().name();
        if kind == "grpSp" {
            let own = one(node, "grpSpPr").and_then(|p| {
                let x = one(p, "xfrm")?;
                let (inner, extent, at) = (one(x, "chOff")?, one(x, "chExt")?, frame(p)?);
                let scale = (at[2] / number(extent, "cx")?.max(1.), at[3] / number(extent, "cy")?.max(1.));
                Some(Within {
                    scale: (within.scale.0 * scale.0, within.scale.1 * scale.1),
                    shift: (within.shift.0 + within.scale.0 * (at[0] - number(inner, "x")? * scale.0), within.shift.1 + within.scale.1 * (at[1] - number(inner, "y")? * scale.1)),
                })
            });
            shapes(node, own.unwrap_or(within), look, seats, out);
            continue;
        }
        if !matches!(kind, "sp" | "pic" | "graphicFrame" | "cxnSp") {
            continue;
        }
        let seat = seat(node);
        let own = if kind == "graphicFrame" { frame(node) } else { one(node, "spPr").and_then(frame) };
        // By its number, then by what sort it is.
        let given = seat.and_then(|(kind, idx)| seats.iter().find(|s| s.0 == kind && s.1 == idx).or_else(|| seats.iter().find(|s| idx != "0" && s.1 == idx)).or_else(|| seats.iter().find(|s| s.0 == kind || (kind == "ctrTitle" && s.0 == "title"))).map(|s| s.2));
        let Some([x, y, w, h]) = own.or(given) else { continue };
        let at = [(x * within.scale.0 + within.shift.0) / look.size.0, (y * within.scale.1 + within.shift.1) / look.size.1, w * within.scale.0 / look.size.0, h * within.scale.1 / look.size.1];
        let paint = one(node, "spPr");
        let title = seat.is_some_and(|(kind, _)| matches!(kind, "title" | "ctrTitle"));
        let usual = if title { 44. } else if seat.is_some_and(|(kind, _)| kind == "body") { 24. } else if seat.is_some() { 20. } else { 18. };
        let listed = seat.is_some_and(|(kind, _)| kind == "body");
        let words: Vec<Line> = if kind == "graphicFrame" {
            all(node, "tr").map(|r| Line { runs: vec![Run { text: all(r, "tc").map(|c| all(c, "t").filter_map(|t| t.text()).collect::<String>()).collect::<Vec<_>>().join("   \u{b7}   "), ..Default::default() }], points: 14., ..Default::default() }).collect()
        } else {
            one(node, "txBody").map(|t| t.children().filter(|n| n.tag_name().name() == "p").map(|p| line(p, usual, listed, look)).collect()).unwrap_or_default()
        };
        let stand = match one(node, "txBody").and_then(|t| one(t, "bodyPr")).and_then(|b| attr(b, "anchor")) {
            Some("ctr") => Side::Middle,
            Some("b") => Side::Right,
            None if title => Side::Middle,
            _ => Side::Left,
        };
        let block = Block {
            at,
            fill: paint.and_then(|p| look.colour(p)),
            line: paint.and_then(|p| one(p, "ln")).and_then(|l| look.colour(l)),
            words,
            stand,
            picture: all(node, "blip").next().and_then(|b| look.zip.read(look.links.get(attr(b, "embed")?)?)),
        };
        if block.fill.is_some() || block.line.is_some() || block.picture.is_some() || block.words.iter().any(|l| l.runs.iter().any(|r| !r.text.trim().is_empty())) {
            out.push(block);
        }
    }
}

fn line(p: Node, usual: f32, listed: bool, look: &Look) -> Line {
    let set = one(p, "pPr");
    let mut out = Line {
        points: usual,
        side: match set.and_then(|s| attr(s, "algn")) {
            Some("ctr") => Side::Middle,
            Some("r") => Side::Right,
            _ => Side::Left,
        },
        level: set.and_then(|s| attr(s, "lvl")).and_then(|l| l.parse().ok()).unwrap_or(0),
        ..Default::default()
    };
    let (mut said, plain) = (0f32, set.is_some_and(|s| one(s, "buNone").is_some()));
    for r in p.children() {
        let text = match r.tag_name().name() {
            "r" | "fld" => one(r, "t").and_then(|t| t.text()).unwrap_or_default().to_string(),
            "br" => "\n".into(),
            _ => continue,
        };
        let own = one(r, "rPr");
        said = said.max(own.and_then(|o| number(o, "sz")).unwrap_or(0.) / 100.);
        let is = |name: &str| own.and_then(|o| attr(o, name)).is_some_and(|v| v == "1" || v == "true");
        out.runs.push(Run { text, bold: is("b"), italic: is("i"), ink: own.and_then(|o| look.colour(o)) });
    }
    if said > 0. {
        out.points = said;
    }
    out.bullet = !plain && (listed || set.is_some_and(|s| one(s, "buChar").is_some() || one(s, "buAutoNum").is_some())) && !out.runs.is_empty();
    out
}

// ---- plain tables ----

pub const CSV_ROWS: usize = 5_000;

/// The rows of a CSV, and whether there were more. A quoted cell may hold the separator, a line
/// break, and a quote written twice.
pub fn csv(text: &str, tabs: bool) -> (Vec<Vec<String>>, bool) {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let first = text.lines().next().unwrap_or_default();
    let count = |c: char| first.matches(c).count();
    let cut = if tabs { '\t' } else if count(';') > count(',') { ';' } else { ',' };
    let (mut rows, mut row, mut cell, mut quoted) = (Vec::new(), Vec::new(), String::new(), false);
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '"' if quoted && chars.peek() == Some(&'"') => {
                chars.next();
                cell.push('"');
            }
            '"' => quoted = !quoted,
            _ if quoted => cell.push(ch),
            _ if ch == cut => row.push(std::mem::take(&mut cell)),
            '\r' | '\n' => {
                if ch == '\r' && chars.peek() == Some(&'\n') {
                    chars.next();
                }
                row.push(std::mem::take(&mut cell));
                rows.push(std::mem::take(&mut row));
                if rows.len() > CSV_ROWS {
                    rows.pop();
                    return (rows, true);
                }
            }
            _ => cell.push(ch),
        }
    }
    if !cell.is_empty() || !row.is_empty() {
        row.push(cell);
        rows.push(row);
    }
    (rows, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A zip with nothing packed, which is all a reader needs to be shown.
    fn zipped(files: &[(&str, &str)]) -> Vec<u8> {
        let (mut out, mut list) = (Vec::new(), Vec::new());
        for (name, body) in files {
            let at = out.len() as u32;
            let sizes = |v: &mut Vec<u8>| {
                v.extend([0u8; 4]);
                v.extend((body.len() as u32).to_le_bytes());
                v.extend((body.len() as u32).to_le_bytes());
                v.extend((name.len() as u16).to_le_bytes());
            };
            out.extend(b"PK\x03\x04\0\0\0\0\0\0\0\0\0\0");
            sizes(&mut out);
            out.extend([0, 0]);
            out.extend(name.as_bytes());
            out.extend(body.as_bytes());
            list.extend(b"PK\x01\x02\0\0\0\0\0\0\0\0\0\0\0\0");
            sizes(&mut list);
            list.extend([0u8; 12]);
            list.extend(at.to_le_bytes());
            list.extend(name.as_bytes());
        }
        let (at, long) = (out.len() as u32, list.len() as u32);
        out.extend(list);
        out.extend(b"PK\x05\x06\0\0\0\0");
        out.extend((files.len() as u16).to_le_bytes());
        out.extend((files.len() as u16).to_le_bytes());
        out.extend(long.to_le_bytes());
        out.extend(at.to_le_bytes());
        out.extend([0, 0]);
        out
    }

    #[test]
    fn word_keeps_its_headings_lists_tables_and_pictures() {
        let doc = r#"<w:document xmlns:w="w" xmlns:r="r" xmlns:a="a"><w:body>
            <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Plan</w:t></w:r></w:p>
            <w:p><w:r><w:t xml:space="preserve">Do </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">it </w:t></w:r><w:hyperlink r:id="r1"><w:r><w:t>now</w:t></w:r></w:hyperlink></w:p>
            <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="3"/></w:numPr></w:pPr><w:r><w:t>one</w:t></w:r></w:p>
            <w:p><w:r><a:blip r:embed="r2"/></w:r></w:p>
            <w:tbl><w:tr><w:tc><w:p><w:r><w:t>A|</w:t></w:r></w:p></w:tc><w:tc><w:p/></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>1</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
        </w:body></w:document>"#;
        let links = r#"<R><Relationship Id="r1" Target="https://a.b" TargetMode="External"/><Relationship Id="r2" Target="media/a.png"/></R>"#;
        let lists = r#"<n><abstractNum abstractNumId="0"><lvl ilvl="0"><numFmt val="bullet"/></lvl></abstractNum><num numId="3"><abstractNumId val="0"/></num></n>"#;
        let read = word(&zipped(&[("word/document.xml", doc), ("word/_rels/document.xml.rels", links), ("word/numbering.xml", lists), ("word/media/a.png", "PNG")])).unwrap();
        let Piece::Prose(first) = &read[0] else { panic!() };
        assert_eq!(first.split_whitespace().collect::<Vec<_>>().join(" "), "## Plan Do **it** [now](<https://a.b>) - one");
        assert_eq!(read[1], Piece::Picture(b"PNG".to_vec()));
        assert_eq!(read[2], Piece::Prose("| A\\| |  |\n| --- | --- |\n| 1 |  |".into()));
    }

    #[test]
    fn excel_keeps_its_styles_merges_formulas_and_dates() {
        let book = r#"<w xmlns:r="r"><sheets><sheet name="Money" r:id="r1"/><sheet name="Gone" state="hidden" r:id="r1"/></sheets></w>"#;
        let links = r#"<R><Relationship Id="r1" Target="worksheets/sheet1.xml"/></R>"#;
        let styles = r#"<s><numFmts><numFmt numFmtId="170" formatCode="0.0&quot;days&quot;"/></numFmts><fonts><font/><font><b/><sz val="14"/><color rgb="FFFF0000"/></font></fonts><fills><fill/><fill><patternFill patternType="solid"><fgColor rgb="FF00FF00"/></patternFill></fill></fills>
            <cellXfs><xf/><xf fontId="1" fillId="1"><alignment horizontal="center"/></xf><xf numFmtId="14"/><xf numFmtId="170"/></cellXfs></s>"#;
        let sheet = r#"<w><cols><col min="2" max="2" width="20"/></cols><sheetData><row r="1" ht="30"><c r="A1" t="s" s="1"><v>0</v></c><c r="B1"/></row><row r="3"><c r="A3" s="2"><v>45000</v></c><c r="B3" s="3"><f>1+1</f><v>2</v></c></row></sheetData><mergeCells><mergeCell ref="A1:B1"/></mergeCells></w>"#;
        let sheets = excel(&zipped(&[("xl/workbook.xml", book), ("xl/_rels/workbook.xml.rels", links), ("xl/styles.xml", styles), ("xl/sharedStrings.xml", "<s><si><r><t>To</t></r><r><t>tal</t></r></si></s>"), ("xl/worksheets/sheet1.xml", sheet)])).unwrap();
        assert_eq!(sheets.len(), 1);
        let s = &sheets[0];
        let head = &s.cells[&(0, 0)];
        assert_eq!((head.text.as_str(), head.span, head.style.bold, head.style.ink, head.style.fill, head.style.side), ("Total", (1, 2), true, Some(0xff0000), Some(0x00ff00), Some(Side::Middle)));
        assert!(!s.cells.contains_key(&(0, 1)));
        assert_eq!(s.cells[&(2, 0)].text, "2023-03-15");
        let sum = &s.cells[&(2, 1)];
        assert_eq!((sum.text.as_str(), sum.formula.as_deref(), sum.number), ("2", Some("1+1"), true));
        assert_eq!((s.columns.clone(), s.rows.len(), s.rows[0].round()), (vec![64., 145.], 3, 40.));
        assert_eq!(place("AB7"), Some((6, 27)));
    }

    #[test]
    fn a_slide_takes_places_from_its_layout_and_colours_from_its_theme() {
        let show = r#"<p xmlns:r="r"><sldIdLst><sldId id="256" r:id="r1"/></sldIdLst><sldSz cx="1000" cy="500"/></p>"#;
        let sp = |place: &str, look: &str, words: &str| format!(r#"<sp><nvSpPr><nvPr>{place}</nvPr></nvSpPr><spPr>{look}</spPr><txBody><bodyPr/><p><r><rPr sz="2000" b="1"><solidFill><schemeClr val="tx1"/></solidFill></rPr><t>{words}</t></r></p></txBody></sp>"#);
        let at = |x: u32| format!(r#"<xfrm><off x="{x}" y="50"/><ext cx="500" cy="100"/></xfrm>"#);
        let slide = format!("<s><cSld><spTree>{}<grpSp><grpSpPr><xfrm><off x=\"500\" y=\"0\"/><ext cx=\"500\" cy=\"500\"/><chOff x=\"0\" y=\"0\"/><chExt cx=\"1000\" cy=\"1000\"/></xfrm></grpSpPr>{}</grpSp></spTree></cSld></s>", sp("<ph type=\"title\"/>", "", "Hello"), sp("", &at(0), "In"));
        let layout = format!("<s><spTree>{}</spTree></s>", sp("<ph type=\"title\"/>", &at(100), ""));
        let deck = slides(&zipped(&[
            ("ppt/presentation.xml", show),
            ("ppt/_rels/presentation.xml.rels", r#"<R><Relationship Id="r1" Target="slides/slide1.xml"/><Relationship Id="r2" Target="theme/theme1.xml"/></R>"#),
            ("ppt/theme/theme1.xml", r#"<t><clrScheme><dk1><sysClr lastClr="112233"/></dk1></clrScheme></t>"#),
            ("ppt/slides/slide1.xml", &slide),
            ("ppt/slides/_rels/slide1.xml.rels", r#"<R><Relationship Id="r1" Target="../slideLayouts/slideLayout1.xml"/></R>"#),
            ("ppt/slideLayouts/slideLayout1.xml", &layout),
        ]))
        .unwrap();
        let blocks = &deck.slides[0].blocks;
        assert_eq!(blocks[0].at, [0.1, 0.1, 0.5, 0.2]);
        assert_eq!((blocks[0].words[0].points, blocks[0].words[0].runs[0].ink, blocks[0].words[0].runs[0].bold), (20., Some(0x112233), true));
        assert_eq!(blocks[1].at, [0.5, 0.05, 0.25, 0.1]);
    }

    #[test]
    fn a_quoted_cell_holds_what_would_end_it() {
        assert_eq!(csv("a,b\r\n\"x, \"\"y\"\"\nz\",2", false).0, [["a", "b"], ["x, \"y\"\nz", "2"]]);
        assert_eq!(csv("a;b;c,d\n", false).0, [["a", "b", "c,d"]]);
        assert_eq!(csv("a\tb,c", true).0, [["a", "b,c"]]);
        let (rows, more) = csv(&"x\n".repeat(CSV_ROWS + 3), false);
        assert_eq!((rows.len(), more), (CSV_ROWS, true));
        assert!(!csv(&"x\n".repeat(CSV_ROWS), false).1);
    }

    #[test]
    fn what_is_not_a_document_is_not_read() {
        assert!(word(b"hello").is_none() && excel(&zipped(&[("a", "b")])).is_none() && slides(b"").is_none());
    }
}
