//! Records: the lines of a log read as the rows of a table.
//!
//! A syntax file (see `syntax.rs`) can have a part named `record` that
//! says how a line is divided into fields. The table of the log view shows
//! one row for each entry of the log and one column for each field.
//!
//! ```toml
//! # A line that does not match `start` belongs to the entry above it.
//! start = '^\d{4}-\d\d-\d\d '
//!
//! [record]
//! kind = "regex"
//! pattern = '^(?P<time>{{iso8601}}) (?P<level>\w+)\s+(?P<message>.*)$'
//!
//! [[record.field]]
//! name = "time"
//! type = "time"
//! ```
//!
//! The kinds of records.
//!   - `regex`: `pattern` is a pattern with named groups, and each group
//!     is a field. `patterns` is a list of such patterns in place of it.
//!     The first one that matches a line gives its fields.
//!   - `json`: every line is a JSON object, and its keys are the fields.
//!     A field named `a.b` is the key `b` of the object under the key `a`.
//!   - `logfmt`: every line is pairs of `key=value`, and the keys are the
//!     fields.
//!   - `delimited`: the fields are divided by `delimiter`, which is a
//!     comma unless the file says otherwise. With `header = true` the
//!     first line of the log names the fields.
//!
//! `columns` lists the fields the table shows, in their order. Without it
//! the table shows the groups of the patterns, the names of the header, or
//! the keys that the first lines of the log have.
//!
//! `[[record.field]]` gives a field a `type`: `text`, `number` or `time`.
//! A field without a type is compared as a number where its values read as
//! numbers, and as text otherwise.
//!
//! Nothing is read into fields when the table is opened. A row is divided
//! into its fields when it is on screen. A column is read for every row
//! only when the user sorts by it, filters by it or asks for its numbers
//! ([`scan_chunks`]).

use std::borrow::Cow;
use std::cmp::Ordering;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};

use regex::bytes::Regex;
use serde::{Deserialize, Serialize};

use crate::error::{AppError, Result};
use crate::lines::FileMap;
use crate::logs::LineSet;
use crate::syntax::{expand, lines_of};

/// How a line is divided into fields.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Regex,
    Json,
    Logfmt,
    Delimited,
}

/// How the values of a field are compared and counted.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FieldType {
    /// As a number where the value reads as one, and as text otherwise.
    Auto,
    Text,
    Number,
    Time,
}

/// One column of the table.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Column {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: FieldType,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct FieldFile {
    name: String,
    #[serde(rename = "type")]
    kind: Option<String>,
}

/// The `record` part of a syntax file as it is written.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RecordFile {
    kind: Option<String>,
    pattern: Option<String>,
    patterns: Option<Vec<String>>,
    delimiter: Option<String>,
    #[serde(default)]
    header: bool,
    columns: Option<Vec<String>>,
    #[serde(default, rename = "field")]
    fields: Vec<FieldFile>,
}

/// How the lines of one log are divided into fields.
#[derive(Debug, Clone)]
pub struct Records {
    pub kind: Kind,
    /// The columns of the table. For a kind whose fields are named by the
    /// lines of the log, they are known after `learn_columns`.
    pub columns: Vec<Column>,
    /// One sentence for each thing in the file that cannot be used.
    pub problems: Vec<String>,
    /// True when the first line of the log names the fields and is not a
    /// row of the table.
    pub header: bool,
    patterns: Vec<Regex>,
    /// For each pattern and each column: the number of the group of the
    /// pattern that has the name of the column.
    groups: Vec<Vec<Option<usize>>>,
    delimiter: u8,
    /// The types the file gives to fields, by the name of the field.
    types: Vec<(String, FieldType)>,
    /// True when the file lists the columns itself.
    listed: bool,
}

fn bad(message: impl Into<String>) -> AppError {
    AppError::new("bad_record", message)
}

impl Records {
    /// Reads the `record` part of a syntax file. Fails when it cannot be
    /// used at all, with the reason.
    pub fn parse(value: &toml::Value) -> Result<Records> {
        let file: RecordFile = value.clone().try_into().map_err(|error| {
            bad("The \"record\" part of this syntax file cannot be read.")
                .with_detail(error)
        })?;
        let kind = match file.kind.as_deref() {
            None | Some("regex") => Kind::Regex,
            Some("json") => Kind::Json,
            Some("logfmt") => Kind::Logfmt,
            Some("delimited") => Kind::Delimited,
            Some(other) => {
                return Err(bad(format!(
                    "\"{other}\" is not a kind of record. The kinds are \
                     regex, json, logfmt and delimited."
                )))
            }
        };
        let mut problems = Vec::new();
        let mut types = Vec::new();
        for field in &file.fields {
            let kind = match field.kind.as_deref() {
                None | Some("auto") => FieldType::Auto,
                Some("text") => FieldType::Text,
                Some("number") => FieldType::Number,
                Some("time") => FieldType::Time,
                Some(other) => {
                    problems.push(format!(
                        "The field \"{}\" has no type: \"{other}\" is not \
                         text, number or time.",
                        field.name
                    ));
                    FieldType::Auto
                }
            };
            types.push((field.name.clone(), kind));
        }
        let mut patterns = Vec::new();
        if kind == Kind::Regex {
            let written: Vec<String> = file
                .patterns
                .clone()
                .or_else(|| file.pattern.clone().map(|one| vec![one]))
                .unwrap_or_default();
            for pattern in &written {
                let made = expand(pattern).and_then(|source| {
                    Regex::new(&source).map_err(|error| error.to_string())
                });
                match made {
                    Ok(pattern) => patterns.push(pattern),
                    Err(why) => {
                        problems.push(format!("A pattern is left out: {why}."))
                    }
                }
            }
            if patterns.is_empty() {
                return Err(bad(
                    "A record of the kind \"regex\" needs a \"pattern\" \
                     that can be read.",
                ));
            }
        }
        let delimiter = match file.delimiter.as_deref() {
            None => b',',
            Some("\\t") | Some("\t") => b'\t',
            Some(one) if one.len() == 1 => one.as_bytes()[0],
            Some(_) => {
                return Err(bad("\"delimiter\" is one character, or \"\\t\"."))
            }
        };
        let mut records = Records {
            kind,
            columns: Vec::new(),
            problems,
            header: kind == Kind::Delimited && file.header,
            patterns,
            groups: Vec::new(),
            delimiter,
            types,
            listed: file.columns.is_some(),
        };
        let names = match (&file.columns, kind) {
            (Some(names), _) => names.clone(),
            (None, Kind::Regex) => {
                let mut names: Vec<String> = Vec::new();
                for pattern in &records.patterns {
                    for name in pattern.capture_names().flatten() {
                        if !names.iter().any(|known| known == name) {
                            names.push(name.to_string());
                        }
                    }
                }
                names
            }
            (None, _) => Vec::new(),
        };
        records.set_columns(names);
        Ok(records)
    }

    /// Makes `names` the columns of the table.
    fn set_columns(&mut self, names: Vec<String>) {
        self.columns = names
            .into_iter()
            .map(|name| Column {
                kind: self
                    .types
                    .iter()
                    .find(|(of, _)| *of == name)
                    .map_or(FieldType::Auto, |(_, kind)| *kind),
                name,
            })
            .collect();
        self.groups = self
            .patterns
            .iter()
            .map(|pattern| {
                self.columns
                    .iter()
                    .map(|column| {
                        pattern
                            .capture_names()
                            .position(|name| name == Some(column.name.as_str()))
                    })
                    .collect()
            })
            .collect();
    }

    /// Finds out the columns of the table from the first lines of the
    /// log, for a file that does not list them and whose kind has none of
    /// its own. `lines` are the first lines of the log, the header first
    /// when there is one.
    ///   - `json` and `logfmt`: the keys of those lines, in the order in
    ///     which they are first seen.
    ///   - `delimited`: the names in the header, or `column 1`,
    ///     `column 2` and so on for as many fields as the first line has.
    pub fn learn_columns(&mut self, lines: &[&[u8]]) {
        if self.listed || self.kind == Kind::Regex {
            return;
        }
        let mut names: Vec<String> = Vec::new();
        match self.kind {
            Kind::Delimited => {
                let first = lines.first().copied().unwrap_or_default();
                let fields = split_delimited(first, self.delimiter);
                names = if self.header {
                    fields.into_iter().map(Cow::into_owned).collect()
                } else {
                    (1..=fields.len())
                        .map(|number| format!("column {number}"))
                        .collect()
                };
            }
            Kind::Json => {
                for line in lines {
                    let Ok(KeysInOrder(keys)) = serde_json::from_slice(line)
                    else {
                        continue;
                    };
                    for key in keys {
                        if !names.contains(&key) {
                            names.push(key);
                        }
                    }
                }
            }
            Kind::Logfmt => {
                for line in lines {
                    for (key, _) in logfmt_pairs(line) {
                        if !names.iter().any(|known| *known == key) {
                            names.push(key.into_owned());
                        }
                    }
                }
            }
            Kind::Regex => {}
        }
        self.set_columns(names);
    }

    /// The value the line has in column `column`, or `None` when it has
    /// none: the line does not match, or has no such field.
    pub fn cell(&self, line: &[u8], column: usize) -> Option<String> {
        let name = &self.columns.get(column)?.name;
        match self.kind {
            Kind::Regex => self.patterns.iter().zip(&self.groups).find_map(
                |(pattern, groups)| {
                    let found = pattern.captures(line)?;
                    Some(groups[column].and_then(|group| {
                        found.get(group).map(|value| {
                            String::from_utf8_lossy(value.as_bytes())
                                .into_owned()
                        })
                    }))
                },
            )?,
            Kind::Json => {
                let value: serde_json::Value =
                    serde_json::from_slice(line).ok()?;
                json_field(&value, name)
            }
            Kind::Logfmt => logfmt_pairs(line)
                .into_iter()
                .find(|(key, _)| key == name)
                .map(|(_, value)| value.into_owned()),
            Kind::Delimited => split_delimited(line, self.delimiter)
                .into_iter()
                .nth(column)
                .map(Cow::into_owned),
        }
    }

    /// True when `line` is divided into fields: a pattern matches it, it
    /// is a JSON object, or it has a pair of logfmt. Every line of a
    /// delimited file is.
    pub fn divides(&self, line: &[u8]) -> bool {
        match self.kind {
            Kind::Regex => {
                self.patterns.iter().any(|pattern| pattern.is_match(line))
            }
            Kind::Json => serde_json::from_slice::<KeysInOrder>(line).is_ok(),
            Kind::Logfmt => line.contains(&b'='),
            Kind::Delimited => true,
        }
    }

    /// The values the line has in every column. A column the line has no
    /// value for gets an empty text.
    pub fn cells(&self, line: &[u8]) -> Vec<String> {
        match self.kind {
            Kind::Json => {
                let value: Option<serde_json::Value> =
                    serde_json::from_slice(line).ok();
                self.columns
                    .iter()
                    .map(|column| {
                        value
                            .as_ref()
                            .and_then(|value| json_field(value, &column.name))
                            .unwrap_or_default()
                    })
                    .collect()
            }
            Kind::Logfmt => {
                let pairs = logfmt_pairs(line);
                self.columns
                    .iter()
                    .map(|column| {
                        pairs
                            .iter()
                            .find(|(key, _)| *key == column.name)
                            .map(|(_, value)| value.to_string())
                            .unwrap_or_default()
                    })
                    .collect()
            }
            Kind::Delimited => {
                let mut fields =
                    split_delimited(line, self.delimiter).into_iter();
                self.columns
                    .iter()
                    .map(|_| {
                        fields.next().map(Cow::into_owned).unwrap_or_default()
                    })
                    .collect()
            }
            Kind::Regex => (0..self.columns.len())
                .map(|column| self.cell(line, column).unwrap_or_default())
                .collect(),
        }
    }

    /// The value the line has in every column, or `None` for a column the
    /// line has no value for. The line is read once for all columns. A
    /// line that no pattern matches, or that cannot be read as its kind,
    /// has no value in any column.
    pub fn fields(&self, line: &[u8]) -> Vec<Option<String>> {
        if self.kind != Kind::Regex {
            return self
                .cells(line)
                .into_iter()
                .map(|value| Some(value).filter(|one| !one.is_empty()))
                .collect();
        }
        for (pattern, groups) in self.patterns.iter().zip(&self.groups) {
            let Some(found) = pattern.captures(line) else {
                continue;
            };
            return groups
                .iter()
                .map(|group| {
                    found.get((*group)?).map(|value| {
                        String::from_utf8_lossy(value.as_bytes()).into_owned()
                    })
                })
                .collect();
        }
        vec![None; self.columns.len()]
    }

    /// What a value of column `column` is compared as.
    pub fn key_of(&self, column: usize, value: Option<&str>) -> Key {
        let Some(value) = value.map(str::trim).filter(|one| !one.is_empty())
        else {
            return Key::Missing;
        };
        let kind = self
            .columns
            .get(column)
            .map_or(FieldType::Auto, |column| column.kind);
        let number = match kind {
            FieldType::Text => None,
            FieldType::Time => parse_time(value).map(|time| time as f64),
            FieldType::Number | FieldType::Auto => {
                value.parse::<f64>().ok().filter(|one| one.is_finite())
            }
        };
        match number {
            Some(number) => Key::Number(number),
            None => Key::Text(value.to_string()),
        }
    }
}

/// A value of a field as it is compared with other values. Numbers come
/// before texts, and a row without a value comes last.
#[derive(Debug, Clone, PartialEq)]
pub enum Key {
    Number(f64),
    Text(String),
    Missing,
}

impl Key {
    pub fn compare(&self, other: &Key) -> Ordering {
        match (self, other) {
            (Key::Number(a), Key::Number(b)) => a.total_cmp(b),
            (Key::Text(a), Key::Text(b)) => a.cmp(b),
            (Key::Missing, Key::Missing) => Ordering::Equal,
            (Key::Number(_), _) => Ordering::Less,
            (_, Key::Number(_)) => Ordering::Greater,
            (Key::Text(_), Key::Missing) => Ordering::Less,
            (Key::Missing, Key::Text(_)) => Ordering::Greater,
        }
    }
}

/// The keys of a JSON object in the order in which they are written.
/// `serde_json::Value` gives the keys of an object in the order of the
/// alphabet, so the keys are read with this type where their order
/// counts.
struct KeysInOrder(Vec<String>);

impl<'de> Deserialize<'de> for KeysInOrder {
    fn deserialize<D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<KeysInOrder, D::Error> {
        struct Keys;
        impl<'de> serde::de::Visitor<'de> for Keys {
            type Value = KeysInOrder;

            fn expecting(
                &self,
                formatter: &mut std::fmt::Formatter,
            ) -> std::fmt::Result {
                formatter.write_str("a JSON object")
            }

            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> std::result::Result<KeysInOrder, A::Error> {
                let mut keys = Vec::new();
                while let Some(key) = map.next_key::<String>()? {
                    map.next_value::<serde::de::IgnoredAny>()?;
                    keys.push(key);
                }
                Ok(KeysInOrder(keys))
            }
        }
        deserializer.deserialize_map(Keys)
    }
}

/// The value of the field `name` of a JSON object, as a text. A name with
/// dots is looked up as a key first, and then as a path through objects.
/// A text is given without its quotes, and any other value as it is
/// written in JSON. `None` for a field that is not there or is null.
fn json_field(value: &serde_json::Value, name: &str) -> Option<String> {
    let found = match value.get(name) {
        Some(found) => found,
        None => name.split('.').try_fold(value, |at, key| at.get(key))?,
    };
    match found {
        serde_json::Value::Null => None,
        serde_json::Value::String(text) => Some(text.clone()),
        other => Some(other.to_string()),
    }
}

/// The pairs of a line in the logfmt notation: `key=value` divided by
/// spaces. A value can be in double quotes, with `\"` for a quote in it.
/// A word without `=` is a key with an empty value.
fn logfmt_pairs(line: &[u8]) -> Vec<(Cow<'_, str>, Cow<'_, str>)> {
    let mut pairs = Vec::new();
    let mut at = 0;
    while at < line.len() {
        while at < line.len() && line[at].is_ascii_whitespace() {
            at += 1;
        }
        let key_start = at;
        while at < line.len()
            && line[at] != b'='
            && !line[at].is_ascii_whitespace()
        {
            at += 1;
        }
        if at == key_start {
            // A lone "=": it is skipped.
            at += 1;
            continue;
        }
        let key = String::from_utf8_lossy(&line[key_start..at]);
        if at >= line.len() || line[at] != b'=' {
            pairs.push((key, Cow::Borrowed("")));
            continue;
        }
        at += 1;
        if at < line.len() && line[at] == b'"' {
            at += 1;
            let mut value = Vec::new();
            while at < line.len() && line[at] != b'"' {
                if line[at] == b'\\' && at + 1 < line.len() {
                    at += 1;
                }
                value.push(line[at]);
                at += 1;
            }
            at += 1;
            let value = String::from_utf8_lossy(&value).into_owned();
            pairs.push((key, Cow::Owned(value)));
        } else {
            let start = at;
            while at < line.len() && !line[at].is_ascii_whitespace() {
                at += 1;
            }
            pairs.push((key, String::from_utf8_lossy(&line[start..at])));
        }
    }
    pairs
}

/// The fields of a line that are divided by `delimiter`. A field can be
/// in double quotes, and then holds the delimiter as an ordinary
/// character and `""` for one quote.
fn split_delimited(line: &[u8], delimiter: u8) -> Vec<Cow<'_, str>> {
    let mut fields = Vec::new();
    let mut at = 0;
    loop {
        if at < line.len() && line[at] == b'"' {
            at += 1;
            let mut value = Vec::new();
            while at < line.len() {
                if line[at] == b'"' {
                    if line.get(at + 1) == Some(&b'"') {
                        at += 1;
                    } else {
                        break;
                    }
                }
                value.push(line[at]);
                at += 1;
            }
            at += 1;
            fields
                .push(Cow::Owned(String::from_utf8_lossy(&value).into_owned()));
            while at < line.len() && line[at] != delimiter {
                at += 1;
            }
        } else {
            let start = at;
            while at < line.len() && line[at] != delimiter {
                at += 1;
            }
            fields.push(String::from_utf8_lossy(&line[start..at]));
        }
        if at >= line.len() {
            break;
        }
        at += 1;
    }
    fields
}

/// The number of days from 1 January 1970 to the day `day` of month
/// `month` of year `year`.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let of_era = year.rem_euclid(400);
    let of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let day_of_era = of_era * 365 + of_era / 4 - of_era / 100 + of_year;
    era * 146_097 + day_of_era - 719_468
}

const MONTHS: [&str; 12] = [
    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct",
    "nov", "dec",
];

/// Reads the digits at the start of `text` as a number, and gives the
/// number with the rest of `text`. `None` when `text` starts with no
/// digit.
fn digits(text: &str) -> Option<(i64, &str)> {
    let end = text
        .find(|c: char| !c.is_ascii_digit())
        .unwrap_or(text.len());
    Some((text[..end].parse().ok()?, &text[end..]))
}

/// Reads `hh:mm:ss`, with a fraction of a second and an offset from UTC
/// after it when they are there, and gives the milliseconds since the
/// start of the day in UTC.
fn clock(text: &str) -> Option<i64> {
    let (hour, rest) = digits(text)?;
    let (minute, rest) = digits(rest.strip_prefix(':')?)?;
    let (second, mut rest) = digits(rest.strip_prefix(':')?)?;
    let mut millis = ((hour * 60 + minute) * 60 + second) * 1000;
    if let Some(fraction) = rest.strip_prefix(['.', ',']) {
        let end = fraction
            .find(|c: char| !c.is_ascii_digit())
            .unwrap_or(fraction.len());
        let shown: String = fraction[..end]
            .chars()
            .chain("000".chars())
            .take(3)
            .collect();
        millis += shown.parse::<i64>().ok()?;
        rest = &fraction[end..];
    }
    let rest = rest.trim_start();
    let sign = match rest.chars().next() {
        Some('+') => 1,
        Some('-') => -1,
        _ => return Some(millis),
    };
    let offset: String = rest[1..]
        .chars()
        .filter(char::is_ascii_digit)
        .take(4)
        .collect();
    if offset.len() < 4 {
        return Some(millis);
    }
    let hours: i64 = offset[..2].parse().ok()?;
    let minutes: i64 = offset[2..].parse().ok()?;
    Some(millis - sign * (hours * 60 + minutes) * 60_000)
}

/// Reads a point in time and gives the milliseconds since 1 January 1970
/// in UTC. `None` for a text that is none of these:
///   - a date and a time as in ISO 8601, such as `2026-12-05T13:27:05Z`
///     or `2026-12-05 13:27:05,120 +0100`
///   - the time of a web server's access log, such as
///     `05/Dec/2026:13:27:05 +0000`
///   - the time of syslog, such as `Dec  5 13:27:05`. It names no year,
///     and is read as a time of the year 1970, so that such times still
///     come in their order within one year.
///   - a number of seconds, milliseconds, microseconds or nanoseconds
///     since 1970, told apart by its size.
///
/// A time without an offset is read as UTC.
pub fn parse_time(text: &str) -> Option<i64> {
    let text = text.trim().trim_matches(['[', ']', '"']);
    if let Ok(number) = text.parse::<f64>() {
        let size = number.abs();
        return Some(if size < 1e11 {
            (number * 1000.0) as i64
        } else if size < 1e14 {
            number as i64
        } else if size < 1e17 {
            (number / 1e3) as i64
        } else {
            (number / 1e6) as i64
        });
    }
    let first = text.chars().next()?;
    if first.is_ascii_alphabetic() {
        // Dec  5 13:27:05
        let month = MONTHS
            .iter()
            .position(|name| text.to_ascii_lowercase().starts_with(name))?;
        let (day, rest) = digits(text[3..].trim_start())?;
        let days = days_from_civil(1970, month as i64 + 1, day);
        return Some(days * 86_400_000 + clock(rest.trim_start())?);
    }
    let (number, rest) = digits(text)?;
    if let Some(rest) = rest.strip_prefix('/') {
        // 05/Dec/2026:13:27:05 +0000
        let month = MONTHS
            .iter()
            .position(|name| rest.to_ascii_lowercase().starts_with(name))?;
        let (year, rest) = digits(rest[3..].strip_prefix('/')?)?;
        let days = days_from_civil(year, month as i64 + 1, number);
        return Some(days * 86_400_000 + clock(rest.strip_prefix(':')?)?);
    }
    let (month, rest) = digits(rest.strip_prefix('-')?)?;
    let (day, rest) = digits(rest.strip_prefix('-')?)?;
    let days = days_from_civil(number, month, day) * 86_400_000;
    match rest.strip_prefix(['T', 't', ' ']) {
        Some(time) => Some(days + clock(time)?),
        None => Some(days),
    }
}

/// The rows of a table: which lines of the file start a row.
#[derive(Debug, Clone)]
pub struct Rows {
    /// The lines that start an entry of the log, for a syntax with
    /// `start`. Without it every line is a row of its own.
    pub starts: Option<LineSet>,
    /// How many lines of the file the table covers: its lines that ended
    /// with a line feed when the table was made.
    pub lines: u64,
    /// True when the first line names the fields and is no row.
    pub header: bool,
}

impl Rows {
    /// How many rows the table has.
    pub fn count(&self) -> u64 {
        let all = match &self.starts {
            Some(starts) => starts.ones(),
            None => self.lines,
        };
        all.saturating_sub(u64::from(self.header))
    }

    /// The line row `row` starts with. Rows and lines are counted from 0.
    pub fn line_of(&self, row: u64) -> Option<u64> {
        let nth = row + u64::from(self.header);
        match &self.starts {
            Some(starts) => starts.select(nth),
            None => (nth < self.lines).then_some(nth),
        }
    }

    /// The line after the last line of row `row`.
    pub fn end_of(&self, row: u64) -> u64 {
        self.line_of(row + 1).unwrap_or(self.lines)
    }

    /// The row that starts with line `line`, or `None` when no row starts
    /// there.
    fn row_at(&self, line: u64) -> Option<u64> {
        let nth = match &self.starts {
            Some(starts) if starts.contains(line) => starts.rank(line),
            Some(_) => return None,
            None if line < self.lines => line,
            None => return None,
        };
        nth.checked_sub(u64::from(self.header))
    }
}

/// Reads the first line of every row of the table, one chunk of the file
/// at a time, and gives what `per_chunk` answers for each chunk, in the
/// order of the file. `per_chunk` gets the rows of one chunk: the number
/// of each row, counted from 0, and its first line.
///
/// The chunks are read by several threads at once, as many as the
/// computer has cores. `superseded` is asked before every chunk. When it
/// answers true the reading stops and the answer is `None`.
pub fn scan_chunks<A: Send>(
    map: &FileMap,
    path: &Path,
    rows: &Rows,
    superseded: &(impl Fn() -> bool + Sync),
    per_chunk: &(impl Fn(&mut dyn Iterator<Item = (u64, &[u8])>) -> A + Sync),
) -> Result<Option<Vec<A>>> {
    let firsts = map.first_lines();
    let next = AtomicUsize::new(0);
    let workers = std::thread::available_parallelism()
        .map_or(1, |count| count.get())
        .min(firsts.len().max(1));
    // The answers of one thread: the number of each chunk it read and
    // the answer for that chunk. `None` when the reading was stopped.
    type Found<A> = Option<Vec<(usize, A)>>;
    let work = || -> Result<Found<A>> {
        let mut found = Vec::new();
        loop {
            let chunk = next.fetch_add(1, AtomicOrdering::SeqCst);
            if chunk >= firsts.len() || firsts[chunk] >= rows.lines {
                return Ok(Some(found));
            }
            if superseded() {
                return Ok(None);
            }
            let read = map.read(path, chunk as u64, None)?;
            let lines = lines_of(read.text.as_bytes());
            let mut of_chunk =
                (firsts[chunk]..rows.lines).zip(lines).filter_map(
                    |(line, text)| rows.row_at(line).map(|row| (row, text)),
                );
            found.push((chunk, per_chunk(&mut of_chunk)));
        }
    };
    let mut parts = Vec::new();
    let mut stopped = false;
    std::thread::scope(|scope| -> Result<()> {
        let handles: Vec<_> = (0..workers).map(|_| scope.spawn(work)).collect();
        for handle in handles {
            match handle.join().expect("a reading thread does not panic")? {
                Some(found) => parts.extend(found),
                None => stopped = true,
            }
        }
        Ok(())
    })?;
    if stopped {
        return Ok(None);
    }
    parts.sort_by_key(|(chunk, _)| *chunk);
    Ok(Some(parts.into_iter().map(|(_, found)| found).collect()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn records(text: &str) -> Records {
        let value: toml::Value = toml::from_str(text).unwrap();
        Records::parse(&value).unwrap()
    }

    #[test]
    fn a_pattern_divides_a_line_into_its_named_groups() {
        let records = records(
            r#"
patterns = [
  '^(?P<time>{{iso8601}}) (?P<level>\w+)\s+(?P<message>.*)$',
  '^(?P<level>\w+): (?P<message>.*)$',
]
[[field]]
name = "time"
type = "time"
"#,
        );
        let names: Vec<&str> =
            records.columns.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, ["time", "level", "message"]);
        assert_eq!(records.columns[0].kind, FieldType::Time);
        let line = b"2026-12-05 10:00:00 WARN  disk is nearly full";
        assert_eq!(
            records.cells(line),
            ["2026-12-05 10:00:00", "WARN", "disk is nearly full"]
        );
        assert_eq!(records.cell(line, 1).as_deref(), Some("WARN"));
        // The second pattern has no time.
        assert_eq!(records.cells(b"ERROR: boom"), ["", "ERROR", "boom"]);
        assert_eq!(records.cells(b"no match"), ["", "", ""]);
        assert_eq!(records.cell(b"no match", 1), None);
    }

    #[test]
    fn a_group_that_a_line_does_not_have_gives_no_value() {
        // The group `queue` is inside the group `message`, and only
        // some lines have it.
        let records = records(
            r#"
pattern = '^(?P<level>\w+) (?P<message>(?:.*?queues/(?P<queue>[\w-]+))?.*)$'
"#,
        );
        let value = |text: &str| Some(text.to_string());
        assert_eq!(
            records.fields(b"INFO moved 3 jobs to queues/mail-out today"),
            [
                value("INFO"),
                value("moved 3 jobs to queues/mail-out today"),
                value("mail-out"),
            ]
        );
        assert_eq!(
            records.fields(b"WARN nothing to move"),
            [value("WARN"), value("nothing to move"), None]
        );
        assert_eq!(records.fields(b""), [None, None, None]);
    }

    #[test]
    fn the_keys_of_the_first_lines_are_the_columns_of_json_and_logfmt() {
        let mut json = records("kind = \"json\"");
        let lines: [&[u8]; 3] = [
            br#"{"time":"t1","level":"info","http":{"status":200}}"#,
            br#"{"time":"t2","msg":"x","count":3,"gone":null}"#,
            b"not json",
        ];
        json.learn_columns(&lines);
        let names: Vec<&str> =
            json.columns.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, ["time", "level", "http", "msg", "count", "gone"]);
        assert_eq!(json.cells(lines[1]), ["t2", "", "", "x", "3", ""]);
        let listed =
            records("kind = \"json\"\ncolumns = [\"http.status\", \"level\"]");
        assert_eq!(listed.cells(lines[0]), ["200", "info"]);
        assert_eq!(listed.cell(lines[0], 0).as_deref(), Some("200"));

        let mut logfmt = records("kind = \"logfmt\"");
        let line = br#"level=warn msg="a \"b\" c" dur=1.5 flag"#;
        logfmt.learn_columns(&[line]);
        assert_eq!(logfmt.cells(line), ["warn", "a \"b\" c", "1.5", ""]);
        assert_eq!(logfmt.cell(line, 2).as_deref(), Some("1.5"));
    }

    #[test]
    fn fields_are_divided_by_a_delimiter_and_named_by_a_header() {
        let mut csv = records("kind = \"delimited\"\nheader = true");
        csv.learn_columns(&[b"time,level,message"]);
        assert!(csv.header);
        assert_eq!(
            csv.cells(br#"t1,"a ""b"", c",x"#),
            ["t1", "a \"b\", c", "x"]
        );
        let mut tabs = records("kind = \"delimited\"\ndelimiter = \"\\t\"");
        tabs.learn_columns(&[b"a\tb"]);
        let names: Vec<&str> =
            tabs.columns.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, ["column 1", "column 2"]);
        assert_eq!(tabs.cells(b"1\t\t3"), ["1", ""]);
    }

    #[test]
    fn a_record_that_cannot_be_used_is_refused_with_the_reason() {
        let parse = |text: &str| {
            Records::parse(&toml::from_str::<toml::Value>(text).unwrap())
        };
        assert!(parse("kind = \"xml\"").unwrap_err().message.contains("xml"));
        assert!(parse("pattern = '('").is_err());
        assert!(parse("kind = \"regex\"").is_err());
        assert!(parse("colour = 1").is_err());
        let odd = parse(
            "pattern = '(?P<a>x)'\n[[field]]\nname = \"a\"\ntype = \"odd\"",
        )
        .unwrap();
        assert_eq!(odd.problems.len(), 1);
    }

    #[test]
    fn values_are_compared_as_numbers_where_they_read_as_numbers() {
        let records = records(
            "pattern = '(?P<n>\\S+) (?P<t>\\S+) (?P<w>.*)'\n\
             [[field]]\nname = \"t\"\ntype = \"time\"\n\
             [[field]]\nname = \"w\"\ntype = \"text\"",
        );
        let key = |column, value| records.key_of(column, Some(value));
        assert_eq!(key(0, "10").compare(&key(0, "9")), Ordering::Greater);
        assert_eq!(key(0, "9").compare(&key(0, "abc")), Ordering::Less);
        assert_eq!(key(2, "10").compare(&key(2, "9")), Ordering::Less);
        assert_eq!(
            key(1, "2026-12-05T10:00:00Z")
                .compare(&key(1, "2026-12-05T11:00:00+02:00")),
            Ordering::Greater
        );
        assert_eq!(
            key(0, "1").compare(&records.key_of(0, None)),
            Ordering::Less
        );
        assert_eq!(records.key_of(0, Some("  ")), Key::Missing);
    }

    #[test]
    fn points_in_time_are_read_in_the_notations_logs_use() {
        let day = 1_796_428_800_000; // 2026-12-05T00:00:00Z
        assert_eq!(parse_time("2026-12-05"), Some(day));
        let at = day + ((13 * 60 + 27) * 60 + 5) * 1000;
        assert_eq!(parse_time("2026-12-05T13:27:05Z"), Some(at));
        assert_eq!(parse_time("2026-12-05 13:27:05.120"), Some(at + 120));
        assert_eq!(parse_time("2026-12-05 13:27:05,1"), Some(at + 100));
        assert_eq!(parse_time("2026-12-05T14:27:05+01:00"), Some(at));
        assert_eq!(parse_time("2026-12-05 12:27:05 -0100"), Some(at));
        assert_eq!(parse_time("[05/Dec/2026:13:27:05 +0000]"), Some(at));
        assert_eq!(
            parse_time("Dec  5 13:27:05"),
            Some(at - days_from_civil(2026, 1, 1) * 86_400_000)
        );
        assert_eq!(parse_time("1796477225"), Some(at));
        assert_eq!(parse_time("1796477225120"), Some(at + 120));
        assert_eq!(parse_time("1796477225120000"), Some(at + 120));
        assert_eq!(parse_time("soon"), None);
        assert_eq!(parse_time(""), None);
    }

    #[test]
    fn rows_start_where_entries_start_and_leave_the_header_out() {
        let mut starts = LineSet::default();
        for line in 0..10 {
            starts.push(line % 3 == 0);
        }
        let rows = Rows {
            starts: Some(starts),
            lines: 10,
            header: false,
        };
        assert_eq!(rows.count(), 4);
        assert_eq!(rows.line_of(1), Some(3));
        assert_eq!((rows.end_of(1), rows.end_of(3)), (6, 10));
        assert_eq!((rows.row_at(6), rows.row_at(7)), (Some(2), None));
        let table = Rows {
            starts: None,
            lines: 5,
            header: true,
        };
        assert_eq!(table.count(), 4);
        assert_eq!(table.line_of(0), Some(1));
        assert_eq!((table.row_at(0), table.row_at(1)), (None, Some(0)));
        assert_eq!(table.line_of(4), None);
    }
}
