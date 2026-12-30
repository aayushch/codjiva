//! What the info panel of the log view says about the fields of a log.
//!
//! The `record` part of a syntax divides the entries of a log into fields
//! (see `records.rs`). For each field this module counts the entries that
//! have a value, the different values, and the values that most entries
//! have ([`Workspace::log_fields`]). It also says when the first and the
//! last entry of the log were written ([`Workspace::log_span`]).
//!
//! What costs time and memory.
//!   - The fields are counted by reading every entry of the file once,
//!     with all cores. What was counted is kept. For a file that was only
//!     added to since, only the lines that were added are read.
//!   - The different values of a field are kept in memory while there
//!     are at most [`VALUES_KEPT`] of them. A field with more, such as the
//!     text of a message, is counted without its values, so the memory
//!     this module uses does not grow with the size of the file.
//!   - The first and the last entry are read from the first and the last
//!     chunk of the file alone.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Mutex;

use serde::Serialize;

use crate::error::{AppError, Result};
use crate::lines::FileMap;
use crate::records::{parse_time, FieldType, Key, Records};
use crate::syntax::{lines_of, Syntax};
use crate::workspace::Workspace;

/// How many different values of one field are kept and counted. A field
/// with more different values is counted without them.
pub const VALUES_KEPT: usize = 10_000;
/// How many of the most frequent values of a field are given.
const TOP_VALUES: usize = 12;
/// How many lines of the start of a file are looked at to find out the
/// fields of a syntax that does not list them, as the table does.
const SAMPLE_LINES: usize = 200;

/// The numbers of a field whose values read as numbers.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Range {
    /// How many values read as numbers.
    pub count: u64,
    pub min: f64,
    pub max: f64,
    pub mean: f64,
}

/// What one field holds in the entries of a log.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldInfo {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: FieldType,
    /// How many entries have a value in the field, and how many have none.
    pub count: u64,
    pub missing: u64,
    /// How many different values there are, or `None` when there are more
    /// than [`VALUES_KEPT`].
    pub distinct: Option<u64>,
    /// The values that most entries have, each with the number of its
    /// entries, the most frequent first. Empty when `distinct` is `None`.
    pub top: Vec<(String, u64)>,
    /// Set when at least one value reads as a number. A field of the type
    /// `time` has its numbers in milliseconds since 1970.
    pub numbers: Option<Range>,
}

/// What the fields of a log hold.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogFields {
    /// See `LinesInfo::stamp`.
    pub stamp: String,
    /// The version of the syntax (`Syntax::version`).
    pub version: String,
    /// How many lines of the file were read, and how many entries of the
    /// log they hold.
    pub lines: u64,
    pub entries: u64,
    pub fields: Vec<FieldInfo>,
    /// One sentence for each thing in the `record` part of the syntax
    /// that cannot be used.
    pub problems: Vec<String>,
    /// False when the reading was stopped because a later one was
    /// started. The numbers are then those of an earlier reading, or 0.
    pub done: bool,
}

/// When the first and the last entry of a log were written.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogSpan {
    /// The name of the field the times are read from, or `None` when no
    /// field of the first entry reads as a point in time.
    pub field: Option<String>,
    /// The value of that field in the first and in the last entry, as it
    /// is written in the log.
    pub first: Option<String>,
    pub last: Option<String>,
    /// The same two points in time in milliseconds since 1970, for a
    /// value that can be read as one.
    pub first_ms: Option<i64>,
    pub last_ms: Option<i64>,
}

/// What was counted for one field.
#[derive(Debug, Clone, Default)]
struct Tally {
    /// How many entries have each value. `None` after more than
    /// [`VALUES_KEPT`] different values were seen.
    values: Option<HashMap<String, u64>>,
    count: u64,
    missing: u64,
    /// Of the values that read as numbers: how many, the least, the
    /// greatest and their sum.
    numbers: u64,
    min: f64,
    max: f64,
    sum: f64,
}

impl Tally {
    fn new() -> Tally {
        Tally {
            values: Some(HashMap::new()),
            min: f64::INFINITY,
            max: f64::NEG_INFINITY,
            ..Tally::default()
        }
    }

    /// Stops keeping the values when there are more than [`VALUES_KEPT`].
    fn limit(&mut self) {
        if self
            .values
            .as_ref()
            .is_some_and(|values| values.len() > VALUES_KEPT)
        {
            self.values = None;
        }
    }

    /// Counts the value one entry has in the field.
    fn add(&mut self, records: &Records, column: usize, value: Option<String>) {
        match records.key_of(column, value.as_deref()) {
            Key::Missing => self.missing += 1,
            key => {
                if let Key::Number(number) = key {
                    self.numbers += 1;
                    self.min = self.min.min(number);
                    self.max = self.max.max(number);
                    self.sum += number;
                }
                self.count += 1;
                if let Some(values) = &mut self.values {
                    *values.entry(value.unwrap_or_default()).or_default() += 1;
                    self.limit();
                }
            }
        }
    }

    /// Adds what was counted in another part of the file.
    fn merge(&mut self, other: Tally) {
        self.count += other.count;
        self.missing += other.missing;
        self.numbers += other.numbers;
        self.min = self.min.min(other.min);
        self.max = self.max.max(other.max);
        self.sum += other.sum;
        match (&mut self.values, other.values) {
            (Some(mine), Some(theirs)) => {
                for (value, count) in theirs {
                    *mine.entry(value).or_default() += count;
                }
                self.limit();
            }
            _ => self.values = None,
        }
    }

    fn info(&self, name: &str, kind: FieldType) -> FieldInfo {
        let mut top: Vec<(String, u64)> = self
            .values
            .iter()
            .flatten()
            .map(|(value, count)| (value.clone(), *count))
            .collect();
        top.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        top.truncate(TOP_VALUES);
        FieldInfo {
            name: name.to_string(),
            kind,
            count: self.count,
            missing: self.missing,
            distinct: self.values.as_ref().map(|values| values.len() as u64),
            top,
            numbers: (self.numbers > 0).then_some(Range {
                count: self.numbers,
                min: self.min,
                max: self.max,
                mean: self.sum / self.numbers as f64,
            }),
        }
    }
}

/// What was counted for the fields of one file, kept until another file
/// or another syntax is asked for.
struct KeptFields {
    path: PathBuf,
    stamp: String,
    version: String,
    records: Records,
    /// How many lines of the file were read, and how many entries they
    /// hold.
    lines: u64,
    entries: u64,
    tallies: Vec<Tally>,
}

/// What the info panel of the log view keeps in the core for a file (see
/// `log_kept.rs`).
#[derive(Default)]
pub struct InfoState {
    fields: Mutex<Option<KeptFields>>,
    /// The number of the reading that was started last (see
    /// `Workspace::log_fields`).
    ticket: AtomicU64,
}

impl InfoState {
    /// Stops the reading that is running.
    pub(crate) fn stop(&self) {
        self.ticket.store(u64::MAX, Ordering::SeqCst);
    }
}

fn no_record() -> AppError {
    AppError::new(
        "no_record",
        "This syntax does not say how the lines of the log are divided \
         into fields. Add a \"record\" part to it.",
    )
}

/// The `record` part of `syntax` with its columns known, for the file
/// that `map` is the map of.
fn records_of(
    syntax: &Syntax,
    map: &FileMap,
    path: &std::path::Path,
) -> Result<Records> {
    let record = syntax.record.as_ref().ok_or_else(no_record)?;
    let mut records = Records::parse(record)?;
    let first = map.read(path, 0, None)?;
    let sample: Vec<&[u8]> =
        lines_of(first.text.as_bytes()).take(SAMPLE_LINES).collect();
    records.learn_columns(&sample);
    Ok(records)
}

/// Counts the fields of the entries in the lines `from` to `to` of a
/// file, counted from 0, with as many threads as the computer has cores.
/// The answer is how many entries those lines hold and what was counted
/// for each field, or `None` when `superseded` answered true and the
/// reading stopped.
fn count_lines(
    map: &FileMap,
    path: &std::path::Path,
    syntax: &Syntax,
    records: &Records,
    (from, to): (u64, u64),
    superseded: &(impl Fn() -> bool + Sync),
) -> Result<Option<(u64, Vec<Tally>)>> {
    let firsts = map.first_lines();
    let fresh = || vec![Tally::new(); records.columns.len()];
    if from >= to || firsts.is_empty() {
        return Ok(Some((0, fresh())));
    }
    // The chunk that holds line `from`.
    let first_chunk = firsts.partition_point(|line| *line <= from) - 1;
    let next = AtomicUsize::new(first_chunk);
    let chunks = firsts.len() - first_chunk;
    let workers = std::thread::available_parallelism()
        .map_or(1, |count| count.get())
        .min(chunks);
    let work = || -> Result<Option<(u64, Vec<Tally>)>> {
        let mut entries = 0;
        let mut tallies = fresh();
        loop {
            let chunk = next.fetch_add(1, Ordering::SeqCst);
            if chunk >= firsts.len() || firsts[chunk] >= to {
                return Ok(Some((entries, tallies)));
            }
            if superseded() {
                return Ok(None);
            }
            let read = map.read(path, chunk as u64, None)?;
            let lines = (firsts[chunk]..to).zip(lines_of(read.text.as_bytes()));
            for (number, line) in lines {
                let header = records.header && number == 0;
                if number < from || header || !syntax.starts(line) {
                    continue;
                }
                entries += 1;
                let values = records.fields(line);
                for (column, value) in values.into_iter().enumerate() {
                    tallies[column].add(records, column, value);
                }
            }
        }
    };
    let mut entries = 0;
    let mut tallies = fresh();
    let mut stopped = false;
    std::thread::scope(|scope| -> Result<()> {
        let handles: Vec<_> = (0..workers).map(|_| scope.spawn(work)).collect();
        for handle in handles {
            match handle.join().expect("a reading thread does not panic")? {
                Some((more, counted)) => {
                    entries += more;
                    for (mine, theirs) in tallies.iter_mut().zip(counted) {
                        mine.merge(theirs);
                    }
                }
                None => stopped = true,
            }
        }
        Ok(())
    })?;
    Ok((!stopped).then_some((entries, tallies)))
}

impl Workspace {
    /// What the fields of the entries of a log hold, for the info panel
    /// of the log view. `stamp` is the stamp `open_lines` gave for the
    /// file. Fails when `syntax` has no `record` part that can be used.
    ///
    /// The lines that end with a line feed are read. What was counted is
    /// kept. For a file that was only added to since, only the lines
    /// that were added are read.
    ///
    /// `ticket` is a number the interface counts up when it asks about
    /// another file or another syntax. A reading stops when a reading
    /// with a greater number has been started.
    pub fn log_fields(
        &self,
        rel: &str,
        stamp: &str,
        syntax: &Syntax,
        ticket: u64,
    ) -> Result<LogFields> {
        let path = self.resolve(rel)?;
        let state = self.log_kept(&path);
        state.info.ticket.fetch_max(ticket, Ordering::SeqCst);
        let map = self.map_for(&path, stamp)?;
        let mut kept = state.info.fields.lock().expect("the lock is whole");
        let same = kept.as_ref().is_some_and(|kept| {
            kept.path == path
                && kept.stamp == map.stamp()
                && kept.version == syntax.version
        });
        if !same {
            let records = records_of(syntax, &map, &path)?;
            *kept = Some(KeptFields {
                path: path.clone(),
                stamp: map.stamp(),
                version: syntax.version.clone(),
                tallies: vec![Tally::new(); records.columns.len()],
                records,
                lines: 0,
                entries: 0,
            });
        }
        let fields = kept.as_mut().expect("the fields were just kept");
        let superseded = || state.info.ticket.load(Ordering::SeqCst) > ticket;
        let to = map.whole_lines();
        let counted = count_lines(
            &map,
            &path,
            syntax,
            &fields.records,
            (fields.lines, to),
            &superseded,
        )?;
        let done = counted.is_some();
        if let Some((entries, tallies)) = counted {
            fields.lines = to.max(fields.lines);
            fields.entries += entries;
            for (mine, theirs) in fields.tallies.iter_mut().zip(tallies) {
                mine.merge(theirs);
            }
        }
        Ok(LogFields {
            stamp: map.stamp(),
            version: syntax.version.clone(),
            lines: fields.lines,
            entries: fields.entries,
            fields: fields
                .records
                .columns
                .iter()
                .zip(&fields.tallies)
                .map(|(column, tally)| tally.info(&column.name, column.kind))
                .collect(),
            problems: fields.records.problems.clone(),
            done,
        })
    }

    /// When the first and the last entry of a log were written. `stamp`
    /// is the stamp `open_lines` gave for the file. Fails when `syntax`
    /// has no `record` part that can be used.
    ///
    /// The times are read from one field: the first field with the type
    /// `time`, or without such a field the first one whose value in the
    /// first entry reads as a point in time. Only the first and the last
    /// chunk of the file are read.
    pub fn log_span(
        &self,
        rel: &str,
        stamp: &str,
        syntax: &Syntax,
    ) -> Result<LogSpan> {
        let path = self.resolve(rel)?;
        let map = self.map_for(&path, stamp)?;
        let records = records_of(syntax, &map, &path)?;
        let first = map.read(&path, 0, None)?;
        let skip = usize::from(records.header);
        let Some(first_entry) = lines_of(first.text.as_bytes())
            .skip(skip)
            .find(|line| syntax.starts(line))
        else {
            return Ok(LogSpan::default());
        };
        let values = records.fields(first_entry);
        let reads =
            |value: &Option<String>| value.as_deref().and_then(parse_time);
        let typed = records
            .columns
            .iter()
            .position(|column| column.kind == FieldType::Time);
        let Some(column) = typed
            .or_else(|| values.iter().position(|one| reads(one).is_some()))
        else {
            return Ok(LogSpan::default());
        };
        let last_chunk = map.first_lines().len().saturating_sub(1) as u64;
        let last = map.read(&path, last_chunk, None)?;
        // A file of one chunk has its header in that chunk.
        let rest: Vec<&[u8]> = lines_of(last.text.as_bytes())
            .skip(if last_chunk == 0 { skip } else { 0 })
            .collect();
        let last_value = rest
            .iter()
            .rev()
            .find(|line| syntax.starts(line))
            .and_then(|line| records.fields(line).swap_remove(column));
        let first_value = values.into_iter().nth(column).flatten();
        Ok(LogSpan {
            field: Some(records.columns[column].name.clone()),
            first_ms: reads(&first_value),
            last_ms: reads(&last_value),
            first: first_value,
            last: last_value,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Write;

    const SHOP: &str = r#"
start = '^\d{4}-'
[record]
pattern = '^(?P<time>\S+ \S+) (?P<level>\w+) (?P<message>(?:.*?took (?P<ms>\d+)ms)?.*)$'
"#;

    fn line(at: u32) -> String {
        let level = match at % 100 {
            0 => "ERROR",
            1..=9 => "WARN",
            _ => "INFO",
        };
        let took = if at.is_multiple_of(2) {
            format!(" took {}ms", at % 50)
        } else {
            String::new()
        };
        let trace = if at.is_multiple_of(100) {
            "\tat run\n"
        } else {
            ""
        };
        format!(
            "2026-12-05 10:{:02}:{:02} {level} request {at}{took}\n{trace}",
            at / 60 % 60,
            at % 60
        )
    }

    #[test]
    fn the_fields_of_a_log_are_counted_and_added_lines_are_read_alone() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("shop.log");
        let text: String = (0..3000).map(line).collect();
        fs::write(&path, &text).unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        let info = ws.open_lines("shop.log").unwrap();
        let syntax = Syntax::parse(SHOP).unwrap();
        let found = ws.log_fields("shop.log", &info.stamp, &syntax, 1).unwrap();
        assert!(found.done);
        assert_eq!((found.lines, found.entries), (3030, 3000));
        let names: Vec<&str> =
            found.fields.iter().map(|one| one.name.as_str()).collect();
        assert_eq!(names, ["time", "level", "message", "ms"]);
        let level = &found.fields[1];
        assert_eq!((level.count, level.missing), (3000, 0));
        assert_eq!(level.distinct, Some(3));
        assert_eq!(
            level.top,
            [
                ("INFO".to_string(), 2700),
                ("WARN".to_string(), 270),
                ("ERROR".to_string(), 30)
            ]
        );
        assert_eq!(level.numbers, None);
        // A field that half of the entries do not have.
        let ms = &found.fields[3];
        assert_eq!((ms.count, ms.missing), (1500, 1500));
        assert_eq!(ms.distinct, Some(25));
        let numbers = ms.numbers.unwrap();
        assert_eq!(
            (numbers.count, numbers.min, numbers.max),
            (1500, 0.0, 48.0)
        );
        assert_eq!(numbers.mean, 24.0);
        // Every message is another one, and at most 12 values are given.
        assert_eq!(found.fields[2].distinct, Some(3000));
        assert_eq!(found.fields[2].top.len(), 12);

        // Lines are added. Only they are read, and the last line, which
        // has no line feed yet, is not counted.
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(
            b"2026-12-05 11:00:00 FATAL down took 900ms\n2026-12-05 11:00:01 IN",
        )
        .unwrap();
        drop(file);
        ws.open_lines("shop.log").unwrap();
        let read = ws.bytes_read_for_tests();
        let found = ws.log_fields("shop.log", &info.stamp, &syntax, 1).unwrap();
        assert_eq!((found.lines, found.entries), (3031, 3001));
        assert_eq!(found.fields[1].distinct, Some(4));
        assert_eq!(found.fields[3].numbers.unwrap().max, 900.0);
        assert!(ws.bytes_read_for_tests() - read < 400_000);
        // Asked again for a file that has not grown, nothing is counted
        // twice.
        let again = ws.log_fields("shop.log", &info.stamp, &syntax, 1).unwrap();
        assert_eq!(again.fields, found.fields);

        // A syntax without a `record` part has no fields.
        let plain = Syntax::parse("name = \"plain\"\n").unwrap();
        let error = ws
            .log_fields("shop.log", &info.stamp, &plain, 2)
            .unwrap_err();
        assert_eq!(error.code, "no_record");
    }

    #[test]
    fn a_field_with_very_many_values_is_counted_without_them() {
        let dir = tempfile::tempdir().unwrap();
        let text: String = (0..VALUES_KEPT as u32 + 500).map(line).collect();
        fs::write(dir.path().join("shop.log"), &text).unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        let info = ws.open_lines("shop.log").unwrap();
        let syntax = Syntax::parse(SHOP).unwrap();
        let found = ws.log_fields("shop.log", &info.stamp, &syntax, 1).unwrap();
        let message = &found.fields[2];
        assert_eq!(message.count, VALUES_KEPT as u64 + 500);
        assert_eq!(message.distinct, None);
        assert!(message.top.is_empty());
        // The other fields keep their values.
        assert_eq!(found.fields[1].distinct, Some(3));
    }

    #[test]
    fn the_span_of_a_log_is_read_from_its_first_and_its_last_entry() {
        let dir = tempfile::tempdir().unwrap();
        let text: String = (0..3000).map(line).collect();
        fs::write(dir.path().join("shop.log"), text + "\tat the end\n")
            .unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        let info = ws.open_lines("shop.log").unwrap();
        let syntax = Syntax::parse(SHOP).unwrap();
        let span = ws.log_span("shop.log", &info.stamp, &syntax).unwrap();
        assert_eq!(span.field.as_deref(), Some("time"));
        assert_eq!(span.first.as_deref(), Some("2026-12-05 10:00:00"));
        assert_eq!(span.last.as_deref(), Some("2026-12-05 10:49:59"));
        assert_eq!(
            span.last_ms.unwrap() - span.first_ms.unwrap(),
            (49 * 60 + 59) * 1000
        );

        // A log whose entries have no point in time has no span.
        fs::write(dir.path().join("plain.log"), "INFO a\nWARN b\n").unwrap();
        let info = ws.open_lines("plain.log").unwrap();
        let levels = Syntax::parse(
            "[record]\npattern = '^(?P<level>\\w+) (?P<message>.*)$'\n",
        )
        .unwrap();
        let span = ws.log_span("plain.log", &info.stamp, &levels).unwrap();
        assert_eq!(span, LogSpan::default());
    }
}
