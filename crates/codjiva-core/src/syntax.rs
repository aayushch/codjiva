//! Line syntax: colours for the lines of a file the user treats as a log.
//!
//! A syntax is a file in the TOML notation that lists rules. A rule has a
//! pattern and a style. The source view asks for the lines of a chunk that
//! rules match, and draws them in the styles of those rules.
//!
//! ```toml
//! name = "Gateway log"
//! # A line that does not match `start` belongs to the line before it.
//! start = '^\d{4}-\d\d-\d\d '
//!
//! [[rule]]
//! name  = "error"
//! match = '\b(ERROR|FATAL)\b'
//! paint = "line"          # the whole line
//! style = "error"
//!
//! [[rule]]
//! name  = "request id"
//! match = 'req=(?P<id>[0-9a-f]{8})'
//! paint = "id"            # only what the group `id` matched
//! style = "cyan"
//! ```
//!
//! What a rule has.
//!   - `name` says what the rule is for. The interface shows it.
//!   - `match` is a pattern in the notation of the `regex` crate. In place
//!     of it, `words` is a list of whole words, any of which matches.
//!   - `paint` says what gets the style: `"line"` for the whole line,
//!     `"match"` for every place the pattern matches, or the name of a
//!     group of the pattern for what that group matched. Without `paint`
//!     the whole line gets it.
//!   - `style` is one of [`STYLES`], or a colour such as `"#ff8800"`.
//!   - `bold`, `italic` and `underline` change the letters. `fill` also
//!     gives the line or the place a pale background in the colour.
//!
//! Which rule wins. The first rule of the file that paints the line and
//! matches gives the line its style. The places of the other rules are
//! painted over the line. Where two places overlap, the place of the rule
//! that comes first in the file is painted.
//!
//! Lines that belong together. With `start`, a line that does not match
//! `start` has the style of the nearest line above it that does. So the
//! lines of a stack trace have the style of the line that reports the
//! error.
//!
//! Named patterns. `{{name}}` in a pattern stands for a pattern that is
//! hard to write by hand, such as `{{iso8601}}` for a date with a time.
//! [`NAMED`] lists them.
//!
//! A rule that cannot be used, because its pattern is not valid or its
//! style is not known, is left out and reported
//! ([`Syntax::problems`]). The other rules of the file still apply.

use std::collections::BTreeMap;

use regex::bytes::{Regex, RegexBuilder, RegexSet};
use serde::{Deserialize, Serialize};

use crate::error::{AppError, Result};

/// The names a rule can give as its `style`. The interface has a colour for
/// each in its light and in its dark theme. The first five are for the
/// levels of a log, and `dim` is for text that matters less.
pub const STYLES: &[&str] = &[
    "error", "warn", "info", "debug", "trace", "dim", "red", "orange",
    "yellow", "green", "cyan", "blue", "purple", "pink",
];

/// The patterns that `{{name}}` stands for in a pattern of a syntax.
pub const NAMED: &[(&str, &str)] = &[
    (
        "iso8601",
        r"\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?",
    ),
    ("date", r"\d{4}-\d\d-\d\d"),
    ("time", r"\d\d:\d\d:\d\d(?:[.,]\d+)?"),
    ("syslog_time", r"[A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d"),
    (
        "clf_time",
        r"\d\d/[A-Z][a-z]{2}/\d{4}:\d\d:\d\d:\d\d [+-]\d{4}",
    ),
    ("ipv4", r"(?:\d{1,3}\.){3}\d{1,3}"),
    (
        "ip",
        r"(?:(?:\d{1,3}\.){3}\d{1,3}|[0-9A-Fa-f:]*:[0-9A-Fa-f:.]+)",
    ),
    (
        "uuid",
        r"[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}",
    ),
    ("hex", r"[0-9A-Fa-f]+"),
    ("int", r"[+-]?\d+"),
    ("number", r"[+-]?\d+(?:\.\d+)?"),
    ("word", r"\S+"),
    (
        "level",
        r"(?i:TRACE|DEBUG|INFO|NOTICE|WARN(?:ING)?|ERROR|ERR|CRIT(?:ICAL)?|FATAL|PANIC)",
    ),
    ("quoted", r#""(?:[^"\\]|\\.)*""#),
];

/// `pattern` with every `{{name}}` replaced by the pattern of that name.
/// Fails for a name that [`NAMED`] does not have.
pub fn expand(pattern: &str) -> std::result::Result<String, String> {
    let mut out = String::with_capacity(pattern.len());
    let mut rest = pattern;
    while let Some(at) = rest.find("{{") {
        let Some(len) = rest[at..].find("}}") else {
            break;
        };
        let name = &rest[at + 2..at + len];
        let Some((_, named)) = NAMED.iter().find(|(known, _)| *known == name)
        else {
            return Err(format!(
                "\"{{{{{name}}}}}\" is not one of the named patterns"
            ));
        };
        out.push_str(&rest[..at]);
        out.push_str("(?:");
        out.push_str(named);
        out.push(')');
        rest = &rest[at + len + 2..];
    }
    out.push_str(rest);
    Ok(out)
}

/// A rule as it is written in a syntax file.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct RuleFile {
    name: String,
    #[serde(rename = "match")]
    pattern: Option<String>,
    words: Option<Vec<String>>,
    paint: Option<String>,
    style: String,
    #[serde(default)]
    bold: bool,
    #[serde(default)]
    italic: bool,
    #[serde(default)]
    underline: bool,
    #[serde(default)]
    fill: bool,
}

/// A syntax file as it is written. `record` is read by `records.rs`.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct SyntaxFile {
    name: Option<String>,
    start: Option<String>,
    #[serde(default, rename = "rule")]
    rules: Vec<RuleFile>,
    record: Option<toml::Value>,
}

/// How the interface draws what a rule matched.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Paint {
    /// The name of the rule.
    pub name: String,
    /// One of [`STYLES`], or a colour such as `#ff8800`.
    pub style: String,
    pub bold: bool,
    pub italic: bool,
    pub underline: bool,
    pub fill: bool,
    /// True when the rule paints whole lines, and false when it paints
    /// places inside lines.
    pub line: bool,
}

/// What of a line a rule paints.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Target {
    Line,
    Match,
    /// The group of the pattern with this number.
    Group(usize),
}

/// A rule that can be used.
#[derive(Debug, Clone)]
struct Rule {
    pattern: Regex,
    target: Target,
}

/// What rules matched in a run of lines.
///   - `lines` has one entry for each line: the number of the rule that
///     gives the line its style, counted from 1, or 0 for none.
///   - `spans` has the places inside lines, ordered by line and then by
///     column: the index of the line in the run, the column of its first
///     character, the column after its last, and the number of the rule,
///     counted from 1. A column counts UTF-16 code units, as the interface
///     counts them. No two places of a line overlap.
///
/// The number of a rule is its position in [`Syntax::paints`] plus 1.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Painted {
    pub lines: Vec<u16>,
    pub spans: Vec<(u32, u32, u32, u16)>,
}

/// A syntax that was read from its file.
#[derive(Debug, Clone)]
pub struct Syntax {
    /// The name the file gives itself, or an empty text.
    pub name: String,
    /// How each rule that can be used is drawn, in the order of the file.
    pub paints: Vec<Paint>,
    /// One sentence for each thing in the file that cannot be used.
    pub problems: Vec<String>,
    /// The `record` part of the file, for `records.rs`.
    pub record: Option<toml::Value>,
    /// The pattern of `start`, as it is written in the file.
    pub start_pattern: Option<String>,
    /// A text that is another one for every other text of the file. What
    /// was painted with a syntax of another version is not right for this
    /// one.
    pub version: String,
    rules: Vec<Rule>,
    /// Tells in one pass which of `rules` match a line.
    set: RegexSet,
    start: Option<Regex>,
}

/// The pattern of a rule: `match` with its named patterns, or the words of
/// `words` as whole words.
fn pattern_of(rule: &RuleFile) -> std::result::Result<String, String> {
    match (&rule.pattern, &rule.words) {
        (Some(_), Some(_)) => {
            Err("it has both \"match\" and \"words\"".to_string())
        }
        (Some(pattern), None) => expand(pattern),
        (None, Some(words)) if !words.is_empty() => {
            let words: Vec<String> =
                words.iter().map(|word| regex::escape(word)).collect();
            Ok(format!(r"\b(?:{})\b", words.join("|")))
        }
        _ => Err("it has neither \"match\" nor \"words\"".to_string()),
    }
}

/// True for a style the interface can draw: one of [`STYLES`], or `#` and
/// three or six hexadecimal digits.
fn style_is_known(style: &str) -> bool {
    STYLES.contains(&style)
        || style.strip_prefix('#').is_some_and(|digits| {
            matches!(digits.len(), 3 | 6)
                && digits.bytes().all(|byte| byte.is_ascii_hexdigit())
        })
}

fn compiled(pattern: &str) -> std::result::Result<Regex, String> {
    RegexBuilder::new(pattern)
        .build()
        .map_err(|error| error.to_string())
}

impl Syntax {
    /// Reads a syntax from the text of its file. Fails when the text is
    /// not TOML or has a key a syntax does not have. A rule that cannot be
    /// used does not make it fail (see [`Syntax::problems`]).
    pub fn parse(text: &str) -> Result<Syntax> {
        let file: SyntaxFile = toml::from_str(text).map_err(|error| {
            AppError::new("bad_syntax", "This syntax file cannot be read.")
                .with_detail(error)
        })?;
        let mut problems = Vec::new();
        let mut paints = Vec::new();
        let mut rules = Vec::new();
        for rule in &file.rules {
            let made = pattern_of(rule).and_then(|pattern| compiled(&pattern));
            let pattern = match made {
                Ok(pattern) => pattern,
                Err(why) => {
                    problems.push(format!(
                        "The rule \"{}\" is left out: {why}.",
                        rule.name
                    ));
                    continue;
                }
            };
            if !style_is_known(&rule.style) {
                problems.push(format!(
                    "The rule \"{}\" is left out: \"{}\" is not a style.",
                    rule.name, rule.style
                ));
                continue;
            }
            let target = match rule.paint.as_deref() {
                None | Some("line") => Target::Line,
                Some("match") => Target::Match,
                Some(group) => {
                    let number = pattern
                        .capture_names()
                        .position(|name| name == Some(group));
                    match number {
                        Some(number) => Target::Group(number),
                        None => {
                            problems.push(format!(
                                "The rule \"{}\" is left out: its pattern \
                                 has no group named \"{group}\".",
                                rule.name
                            ));
                            continue;
                        }
                    }
                }
            };
            paints.push(Paint {
                name: rule.name.clone(),
                style: rule.style.clone(),
                bold: rule.bold,
                italic: rule.italic,
                underline: rule.underline,
                fill: rule.fill,
                line: target == Target::Line,
            });
            rules.push(Rule { pattern, target });
        }
        let start = match &file.start {
            None => None,
            Some(pattern) => {
                match expand(pattern).and_then(|pattern| compiled(&pattern)) {
                    Ok(pattern) => Some(pattern),
                    Err(why) => {
                        problems.push(format!("\"start\" is left out: {why}."));
                        None
                    }
                }
            }
        };
        let set = RegexSet::new(rules.iter().map(|rule| rule.pattern.as_str()))
            .map_err(|error| {
                AppError::new(
                    "bad_syntax",
                    "The rules of this syntax file are too large together.",
                )
                .with_detail(error)
            })?;
        Ok(Syntax {
            name: file.name.unwrap_or_default(),
            paints,
            problems,
            record: file.record,
            start_pattern: file.start,
            version: crate::workspace::hash_bytes(text.as_bytes()),
            rules,
            set,
            start,
        })
    }

    /// True when the syntax has `start`, so that a line can have the style
    /// of a line above it.
    pub fn joins_lines(&self) -> bool {
        self.start.is_some()
    }

    /// True when `line` starts a new entry of the log: the syntax has no
    /// `start`, or `line` matches it.
    pub fn starts(&self, line: &[u8]) -> bool {
        self.start.as_ref().is_none_or(|start| start.is_match(line))
    }

    /// The number of the rule that gives `line` its style, counted from 1,
    /// or 0 when no rule that paints lines matches it.
    fn line_rule(&self, line: &[u8]) -> u16 {
        self.set
            .matches(line)
            .iter()
            .find(|at| self.rules[*at].target == Target::Line)
            .map_or(0, |at| at as u16 + 1)
    }

    /// The number of the rule that gives `line` its style, counted from
    /// 1, or 0 for none. `current` is the answer for the line in front of
    /// it. A line that starts an entry of the log has the rule that
    /// matches it. Any other line has `current`.
    pub fn rule_of(&self, line: &[u8], current: u16) -> u16 {
        if self.starts(line) {
            self.line_rule(line)
        } else {
            current
        }
    }

    /// The number of the rule whose style the lines after `bytes` have
    /// while they do not match `start`: that of the last line of `bytes`
    /// that matches `start`. `None` when no line of `bytes` matches it, or
    /// the syntax has no `start`.
    ///
    /// `bytes` are lines of the file. With `whole_first` false, `bytes`
    /// start in the middle of a line, and that line is not looked at.
    pub fn carried_from(&self, bytes: &[u8], whole_first: bool) -> Option<u16> {
        self.start.as_ref()?;
        let mut lines: Vec<&[u8]> = lines_of(bytes).collect();
        if !whole_first && !lines.is_empty() {
            lines.remove(0);
        }
        lines
            .into_iter()
            .rev()
            .find(|line| self.starts(line))
            .map(|line| self.line_rule(line))
    }

    /// What the rules match in `bytes`, which are whole lines of a file.
    /// `carried` is the number of the rule whose style the first lines
    /// have while they do not match `start` (see `carried_from`), or 0.
    pub fn paint(&self, bytes: &[u8], carried: u16) -> Painted {
        let mut painted = Painted::default();
        let mut current = carried;
        // The places of one line, as bytes of the line: where each starts,
        // where it ends, and the number of its rule.
        let mut places: Vec<(usize, usize, u16)> = Vec::new();
        for (at, line) in lines_of(bytes).enumerate() {
            let matched = self.set.matches(line);
            if self.starts(line) {
                current = matched
                    .iter()
                    .find(|rule| self.rules[*rule].target == Target::Line)
                    .map_or(0, |rule| rule as u16 + 1);
            }
            painted.lines.push(current);
            places.clear();
            for number in matched.iter() {
                let rule = &self.rules[number];
                let found: Vec<(usize, usize)> = match rule.target {
                    Target::Line => continue,
                    Target::Match => rule
                        .pattern
                        .find_iter(line)
                        .map(|found| (found.start(), found.end()))
                        .collect(),
                    Target::Group(group) => rule
                        .pattern
                        .captures_iter(line)
                        .filter_map(|found| found.get(group))
                        .map(|found| (found.start(), found.end()))
                        .collect(),
                };
                for (start, end) in found {
                    add_place(&mut places, start, end, number as u16 + 1);
                }
            }
            places.sort_unstable();
            for &(start, end, rule) in &places {
                painted.spans.push((
                    at as u32,
                    utf16_len(&line[..start]),
                    utf16_len(&line[..end]),
                    rule,
                ));
            }
        }
        painted
    }

    /// How many lines of `bytes` each rule matches, in the order of
    /// [`Syntax::paints`], and how many lines no rule matches. For the
    /// report that tells an agent how well a syntax it wrote fits a file.
    pub fn coverage(&self, bytes: &[u8]) -> (Vec<u64>, u64) {
        let mut by_rule = vec![0u64; self.rules.len()];
        let mut unmatched = 0;
        for line in lines_of(bytes) {
            let matched = self.set.matches(line);
            if !matched.matched_any() {
                unmatched += 1;
            }
            for rule in matched.iter() {
                by_rule[rule] += 1;
            }
        }
        (by_rule, unmatched)
    }
}

/// The lines of `bytes`, each without its line feed and without a carriage
/// return in front of the line feed. A line feed at the end of `bytes` ends
/// the last line and does not start an empty one, as in `linesOf` of
/// `ui/src/lib/highlight-core.ts`. No bytes are no lines.
pub fn lines_of(bytes: &[u8]) -> impl Iterator<Item = &[u8]> {
    let body = bytes.strip_suffix(b"\n").unwrap_or(bytes);
    let none = bytes.is_empty();
    body.split(|byte| *byte == b'\n')
        .filter(move |_| !none)
        .map(|line| line.strip_suffix(b"\r").unwrap_or(line))
}

/// How many UTF-16 code units the text in `bytes` has.
fn utf16_len(bytes: &[u8]) -> u32 {
    if bytes.is_ascii() {
        return bytes.len() as u32;
    }
    String::from_utf8_lossy(bytes).encode_utf16().count() as u32
}

/// Adds the place from `start` to `end` of a line to `places`, for the
/// rule `rule`. The parts of it that a place of `places` covers are left
/// out, because the rules that come first in the file were added first.
fn add_place(
    places: &mut Vec<(usize, usize, u16)>,
    start: usize,
    end: usize,
    rule: u16,
) {
    // The parts of the place that are still free.
    let mut free = vec![(start, end)];
    for &(taken_start, taken_end, _) in places.iter() {
        let mut next = Vec::with_capacity(free.len() + 1);
        for (from, to) in free {
            if taken_end <= from || taken_start >= to {
                next.push((from, to));
                continue;
            }
            if from < taken_start {
                next.push((from, taken_start));
            }
            if taken_end < to {
                next.push((taken_end, to));
            }
        }
        free = next;
    }
    for (from, to) in free {
        if from < to {
            places.push((from, to, rule));
        }
    }
}

/// What the interface lists of a syntax.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyntaxInfo {
    /// The name of the file without `.toml`. A syntax is known by it.
    pub id: String,
    /// The name the file gives itself, or `id` when it gives none.
    pub name: String,
    /// True for a syntax that ships with the app and that the user has no
    /// file of their own for.
    pub builtin: bool,
    /// True when a syntax of this id ships with the app, also when the
    /// user has a file of their own for it.
    pub ships: bool,
    pub paints: Vec<Paint>,
    pub problems: Vec<String>,
    /// True when the file also says how the lines of the log are read as
    /// records (see `records.rs`).
    pub has_record: bool,
    /// A text that is another one whenever the file changed.
    pub version: String,
}

/// One line of the list that says which syntax a file gets.
///   - `pattern` names files. A pattern that is the full path of a file
///     names that file. A pattern with a `/` in it is matched against the
///     path of a file inside its workspace, and any other pattern against
///     the name of a file. `*` stands for any characters, as in a glob.
///   - `syntax` is the id of the syntax, or an empty text for "no syntax".
///   - `force` is true when the syntax also replaces the colours of a file
///     whose language the app colours by itself. The user agreed to that.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Association {
    pub pattern: String,
    pub syntax: String,
    #[serde(default)]
    pub force: bool,
}

macro_rules! syntax_file {
    ($id:literal) => {
        (
            $id,
            include_str!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../resources/syntax/",
                $id,
                ".toml"
            )),
        )
    };
}

/// The syntaxes that ship with the app: the id and the text of each.
pub const BUNDLED: &[(&str, &str)] = &[
    syntax_file!("levels"),
    syntax_file!("access"),
    syntax_file!("json-lines"),
    syntax_file!("logfmt"),
    syntax_file!("syslog"),
];

/// The syntax files of the user and the list that says which file gets
/// which syntax. Both are in the folder `syntax` of the folder the app
/// keeps its own files in, so they are the same for every workspace.
pub struct SyntaxStore {
    dir: std::path::PathBuf,
    /// The syntaxes that were read, by their id, each with the text it was
    /// read from. A syntax is read again when its text is another one.
    read: std::sync::Mutex<BTreeMap<String, (String, std::sync::Arc<Syntax>)>>,
}

/// The name of the file that holds the list of [`Association`]s.
const ASSOCIATIONS_FILE: &str = "associations.json";

/// True for an id that can be the name of a syntax file: letters, digits,
/// `-`, `_` and `.`, and not empty. An id is never a path.
fn id_is_valid(id: &str) -> bool {
    !id.is_empty()
        && !id.starts_with('.')
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
}

impl SyntaxStore {
    /// The store in the folder `syntax` of `config_dir`.
    pub fn new(config_dir: &std::path::Path) -> SyntaxStore {
        SyntaxStore {
            dir: config_dir.join("syntax"),
            read: std::sync::Mutex::new(BTreeMap::new()),
        }
    }

    /// The folder the syntax files of the user are in.
    pub fn dir(&self) -> &std::path::Path {
        &self.dir
    }

    /// The file of the user for the syntax `id`.
    pub fn path_of(&self, id: &str) -> Result<std::path::PathBuf> {
        if !id_is_valid(id) {
            return Err(AppError::new(
                "bad_syntax_id",
                "That is not the name of a syntax.",
            ));
        }
        Ok(self.dir.join(format!("{id}.toml")))
    }

    /// The text of the syntax `id`: the file of the user when there is
    /// one, and otherwise the syntax of that id that ships with the app.
    /// The second answer is true for the one that ships with the app.
    pub fn text_of(&self, id: &str) -> Result<(String, bool)> {
        let path = self.path_of(id)?;
        if let Ok(text) = std::fs::read_to_string(&path) {
            return Ok((text, false));
        }
        BUNDLED
            .iter()
            .find(|(known, _)| *known == id)
            .map(|(_, text)| (text.to_string(), true))
            .ok_or_else(|| {
                AppError::new("no_such_syntax", "There is no such syntax.")
            })
    }

    /// The syntax `id` as it is in its file now. A syntax whose file did
    /// not change since it was read is not read again.
    pub fn get(&self, id: &str) -> Result<std::sync::Arc<Syntax>> {
        let (text, _) = self.text_of(id)?;
        let mut read = self.read.lock().expect("the syntax lock is whole");
        if let Some((known, syntax)) = read.get(id) {
            if *known == text {
                return Ok(syntax.clone());
            }
        }
        let syntax = std::sync::Arc::new(Syntax::parse(&text)?);
        read.insert(id.to_string(), (text, syntax.clone()));
        Ok(syntax)
    }

    /// Every syntax: the files of the user and the ones that ship with the
    /// app, ordered by name. A file that cannot be read as a syntax is
    /// listed with the reason as its only problem.
    pub fn list(&self) -> Vec<SyntaxInfo> {
        let mut ids: Vec<String> =
            BUNDLED.iter().map(|(id, _)| id.to_string()).collect();
        if let Ok(entries) = std::fs::read_dir(&self.dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                let id = path.file_stem().map(|s| s.to_string_lossy());
                if path.extension().is_some_and(|e| e == "toml") {
                    if let Some(id) = id.filter(|id| id_is_valid(id)) {
                        ids.push(id.into_owned());
                    }
                }
            }
        }
        ids.sort();
        ids.dedup();
        let mut list: Vec<SyntaxInfo> = ids
            .into_iter()
            .filter_map(|id| {
                let (text, builtin) = self.text_of(&id).ok()?;
                let version = crate::workspace::hash_bytes(text.as_bytes());
                Some(match self.get(&id) {
                    Ok(syntax) => SyntaxInfo {
                        name: if syntax.name.is_empty() {
                            id.clone()
                        } else {
                            syntax.name.clone()
                        },
                        ships: BUNDLED.iter().any(|(known, _)| *known == id),
                        id,
                        builtin,
                        paints: syntax.paints.clone(),
                        problems: syntax.problems.clone(),
                        has_record: syntax.record.is_some(),
                        version,
                    },
                    Err(error) => SyntaxInfo {
                        name: id.clone(),
                        ships: BUNDLED.iter().any(|(known, _)| *known == id),
                        id,
                        builtin,
                        paints: Vec::new(),
                        problems: vec![match error.detail {
                            Some(detail) => {
                                format!("{} {detail}", error.message)
                            }
                            None => error.message,
                        }],
                        has_record: false,
                        version,
                    },
                })
            })
            .collect();
        list.sort_by_key(|info| info.name.to_lowercase());
        list
    }

    /// Writes `text` as the file of the user for the syntax `id`. Fails
    /// when `text` cannot be read as a syntax, and writes nothing then.
    pub fn save(&self, id: &str, text: &str) -> Result<()> {
        let path = self.path_of(id)?;
        Syntax::parse(text)?;
        std::fs::create_dir_all(&self.dir)
            .and_then(|_| std::fs::write(&path, text))
            .map_err(|e| AppError::io("save the syntax file", e))
    }

    /// Removes the file of the user for the syntax `id`, and every line of
    /// the list of associations that names it, unless a syntax of that id
    /// ships with the app and so is still there.
    pub fn delete(&self, id: &str) -> Result<()> {
        let path = self.path_of(id)?;
        if path.exists() {
            std::fs::remove_file(&path)
                .map_err(|e| AppError::io("remove the syntax file", e))?;
        }
        if !BUNDLED.iter().any(|(known, _)| *known == id) {
            let kept: Vec<Association> = self
                .associations()
                .into_iter()
                .filter(|one| one.syntax != id)
                .collect();
            self.set_associations(&kept)?;
        }
        Ok(())
    }

    /// An id for a new syntax that is made from `name` and that no syntax
    /// has yet: the letters and digits of `name` in small letters with `-`
    /// between the words, and a number after it when that is taken.
    pub fn free_id(&self, name: &str) -> String {
        let mut base = String::new();
        for c in name.chars() {
            if c.is_ascii_alphanumeric() {
                base.push(c.to_ascii_lowercase());
            } else if !base.ends_with('-') && !base.is_empty() {
                base.push('-');
            }
        }
        let base = base.trim_end_matches('-');
        let base = if base.is_empty() { "syntax" } else { base };
        let taken = |id: &str| self.text_of(id).is_ok();
        if !taken(base) {
            return base.to_string();
        }
        (2..)
            .map(|number| format!("{base}-{number}"))
            .find(|id| !taken(id))
            .expect("some number is not taken")
    }

    /// The list that says which file gets which syntax, in the order the
    /// user made it. Empty when there is none or it cannot be read.
    pub fn associations(&self) -> Vec<Association> {
        std::fs::read_to_string(self.dir.join(ASSOCIATIONS_FILE))
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default()
    }

    pub fn set_associations(&self, list: &[Association]) -> Result<()> {
        let text = serde_json::to_string_pretty(list)
            .expect("a list of associations is JSON");
        std::fs::create_dir_all(&self.dir)
            .and_then(|_| {
                std::fs::write(self.dir.join(ASSOCIATIONS_FILE), text)
            })
            .map_err(|e| AppError::io("save the list of syntaxes", e))
    }

    /// The line of the list of associations that applies to a file, or
    /// `None` when none does. `path` is the full path of the file, and
    /// `rel` its path inside its workspace.
    ///   - A line whose pattern is the full path of the file comes before
    ///     every other line.
    ///   - Of the other lines, the first one in the list whose pattern
    ///     matches applies.
    ///   - For a file whose language the app colours by itself
    ///     (`coloured` true), only lines with `force` count.
    pub fn association_of(
        &self,
        path: &std::path::Path,
        rel: &str,
        coloured: bool,
    ) -> Option<Association> {
        let list = self.associations();
        let full = path.to_string_lossy();
        let name = rel.rsplit('/').next().unwrap_or(rel);
        let usable = |one: &&Association| one.force || !coloured;
        if let Some(exact) = list
            .iter()
            .filter(usable)
            .find(|one| one.pattern == full.as_ref())
        {
            return Some(exact.clone());
        }
        list.iter()
            .filter(usable)
            .find(|one| {
                let Ok(glob) = globset::Glob::new(&one.pattern) else {
                    return false;
                };
                let matcher = glob.compile_matcher();
                if one.pattern.contains('/') {
                    matcher.is_match(rel)
                } else {
                    matcher.is_match(name)
                }
            })
            .cloned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GATEWAY: &str = r#"
name = "Gateway log"
start = '^\d{4}-\d\d-\d\d '

[[rule]]
name = "error"
match = '\b(ERROR|FATAL)\b'
style = "error"

[[rule]]
name = "warning"
words = ["WARN"]
paint = "line"
style = "warn"
fill = true

[[rule]]
name = "request id"
match = 'req=(?P<id>[0-9a-f]{4})'
paint = "id"
style = "cyan"

[[rule]]
name = "time"
match = '{{iso8601}}'
paint = "match"
style = "dim"
"#;

    #[test]
    fn the_first_line_rule_that_matches_gives_a_line_its_style() {
        let syntax = Syntax::parse(GATEWAY).unwrap();
        assert!(syntax.problems.is_empty());
        assert_eq!(syntax.name, "Gateway log");
        let names: Vec<&str> =
            syntax.paints.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names, ["error", "warning", "request id", "time"]);
        let text = "2026-12-05 10:00:00 INFO  started\n\
                    2026-12-05 10:00:01 WARN  slow, then ERROR\n\
                    2026-12-05 10:00:02 WARN  slow\r\n";
        let painted = syntax.paint(text.as_bytes(), 0);
        // The second line matches both line rules. The first one wins.
        assert_eq!(painted.lines, [0, 1, 2]);
    }

    #[test]
    fn places_are_painted_by_their_columns_and_do_not_overlap() {
        let syntax = Syntax::parse(GATEWAY).unwrap();
        let painted = syntax
            .paint("2026-12-05 10:00:00 INFO  é req=00ff done\n".as_bytes(), 0);
        // The time, then the id. The letter in front of the id is two bytes
        // and one UTF-16 code unit.
        assert_eq!(painted.spans, [(0, 0, 19, 4), (0, 32, 36, 3)]);

        let both = Syntax::parse(
            "[[rule]]\nname=\"a\"\nmatch='bcd'\npaint=\"match\"\nstyle=\"red\"\n\
             [[rule]]\nname=\"b\"\nmatch='abcdef'\npaint=\"match\"\nstyle=\"blue\"\n",
        )
        .unwrap();
        // The first rule keeps its place, and the second gets the rest.
        assert_eq!(
            both.paint(b"abcdef\n", 0).spans,
            [(0, 0, 1, 2), (0, 1, 4, 1), (0, 4, 6, 2)]
        );
    }

    #[test]
    fn a_line_that_does_not_start_an_entry_has_the_style_of_the_one_above() {
        let syntax = Syntax::parse(GATEWAY).unwrap();
        let text = "2026-12-05 10:00:00 ERROR failed\n\
                    \tat run (a.go:1)\n\
                    \tat main (a.go:9)\n\
                    2026-12-05 10:00:01 INFO  fine\n\
                    more of the same\n";
        assert_eq!(syntax.paint(text.as_bytes(), 0).lines, [1, 1, 1, 0, 0]);
        // The first lines of a chunk go on from the chunk before.
        assert_eq!(
            syntax.paint(b"\tat main (a.go:9)\nlast\n", 2).lines,
            [2, 2]
        );
        let before = b"cut line\n2026-12-05 10:00:00 WARN x\n\tat a\n";
        assert_eq!(syntax.carried_from(before, false), Some(2));
        assert_eq!(syntax.carried_from(b"\tat a\n\tat b\n", true), None);
        // A first line that is cut is not looked at.
        assert_eq!(
            syntax.carried_from(b"2026-12-05 10:00:00 WARN x\n", false),
            None
        );
    }

    #[test]
    fn a_rule_that_cannot_be_used_is_left_out_and_reported() {
        let syntax = Syntax::parse(
            r##"
[[rule]]
name = "bad pattern"
match = '(unclosed'
style = "red"

[[rule]]
name = "bad style"
match = 'x'
style = "sparkly"

[[rule]]
name = "no group"
match = 'x'
paint = "id"
style = "red"

[[rule]]
name = "bad name"
match = '{{nothing}}'
style = "red"

[[rule]]
name = "good"
match = 'x'
style = "#f80"
"##,
        )
        .unwrap();
        assert_eq!(syntax.paints.len(), 1);
        assert_eq!(syntax.problems.len(), 4);
        assert!(syntax.problems[1].contains("\"sparkly\" is not a style"));
        assert!(syntax.problems[3].contains("{{nothing}}"));
        assert_eq!(syntax.paint(b"x\ny\n", 0).lines, [1, 0]);
        // A file that is not a syntax at all is refused.
        assert_eq!(Syntax::parse("colour = 1").unwrap_err().code, "bad_syntax");
    }

    #[test]
    fn every_syntax_that_ships_with_the_app_can_be_used() {
        for (id, text) in BUNDLED {
            let syntax = Syntax::parse(text).unwrap();
            assert!(syntax.problems.is_empty(), "{id}: {:?}", syntax.problems);
            assert!(!syntax.paints.is_empty(), "{id}");
        }
        let access = Syntax::parse(BUNDLED[1].1).unwrap();
        let line = b"10.0.0.1 - - [05/Dec/2026:13:27:05 +0000] \
                     \"GET /items HTTP/1.1\" 503 512\n";
        assert_eq!(access.paint(line, 0).lines, [1]);
    }

    #[test]
    fn lines_are_counted_as_the_interface_counts_them() {
        let count = |text: &str| lines_of(text.as_bytes()).count();
        assert_eq!(count(""), 0);
        assert_eq!(count("a"), 1);
        assert_eq!(count("a\n"), 1);
        assert_eq!(count("a\n\n"), 2);
        assert_eq!(count("\n"), 1);
    }

    #[test]
    fn the_store_keeps_syntax_files_and_says_which_file_gets_which() {
        let config = tempfile::tempdir().unwrap();
        let store = SyntaxStore::new(config.path());
        // Without a file of the user, the syntaxes that ship are listed.
        let shipped = store.list();
        assert_eq!(shipped.len(), BUNDLED.len());
        assert!(shipped.iter().all(|one| one.builtin));

        assert_eq!(store.free_id("Gateway log!"), "gateway-log");
        store.save("gateway-log", GATEWAY).unwrap();
        assert_eq!(store.free_id("Gateway log"), "gateway-log-2");
        assert_eq!(store.free_id("Levels"), "levels-2");
        assert!(store.save("../x", GATEWAY).is_err());
        assert!(store.save("broken", "colour = 1").is_err());
        let mine = store.get("gateway-log").unwrap();
        assert_eq!(mine.paints.len(), 4);
        // The same file is not read again.
        assert!(std::sync::Arc::ptr_eq(
            &mine,
            &store.get("gateway-log").unwrap()
        ));
        std::fs::write(store.path_of("gateway-log").unwrap(), "name = \"x\"")
            .unwrap();
        assert_eq!(store.get("gateway-log").unwrap().paints.len(), 0);

        let root = config.path().join("ws");
        let file = root.join("logs/gateway.log");
        let line = |pattern: &str, syntax: &str, force: bool| Association {
            pattern: pattern.to_string(),
            syntax: syntax.to_string(),
            force,
        };
        store
            .set_associations(&[
                line("*.log", "levels", false),
                line("logs/*.log", "syslog", false),
                line("*.go", "levels", true),
                line(&file.to_string_lossy(), "gateway-log", false),
            ])
            .unwrap();
        let of = |path: &std::path::Path, rel: &str, coloured: bool| {
            store
                .association_of(path, rel, coloured)
                .map(|one| one.syntax)
        };
        // The line for the file itself comes first, then the list in order.
        assert_eq!(
            of(&file, "logs/gateway.log", false).as_deref(),
            Some("gateway-log")
        );
        assert_eq!(
            of(&root.join("logs/b.log"), "logs/b.log", false).as_deref(),
            Some("levels")
        );
        assert_eq!(of(&root.join("a.txt"), "a.txt", false), None);
        // A file the app colours by itself gets a syntax only by a line
        // the user agreed to.
        assert_eq!(of(&root.join("a.log"), "a.log", true), None);
        assert_eq!(
            of(&root.join("a.go"), "a.go", true).as_deref(),
            Some("levels")
        );

        store.delete("gateway-log").unwrap();
        assert!(store.get("gateway-log").is_err());
        assert_eq!(store.associations().len(), 3);
        // A syntax that ships with the app is still there after its file
        // of the user is removed, and so are the lines that name it.
        store.save("levels", GATEWAY).unwrap();
        store.delete("levels").unwrap();
        assert!(store.get("levels").is_ok());
        assert_eq!(store.associations().len(), 3);
    }
}
