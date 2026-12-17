//! The table of the log view: the entries of a log as rows, and their
//! fields as columns (see `records.rs` for how a line is divided into
//! fields).
//!
//! A table is a picture of the file at one moment. It covers the lines
//! the file had when the table was opened, and does not change while the
//! file grows. Opening it again takes the lines in that were added since.
//!
//! What costs time.
//!   - Opening a table reads nothing but the first lines of the file, for
//!     a syntax without `start`. With `start` the file is read once to
//!     find the lines that start an entry, and after that only the lines
//!     that were added.
//!   - The rows on screen are divided into fields when they are asked for.
//!   - Sorting, filtering and the numbers of a column read the whole file
//!     once, with all cores (`records::scan_chunks`). The order of the
//!     rows of the view that was asked for last is kept.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex};

use regex::bytes::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};

use crate::error::{AppError, Result};
use crate::lines::FileMap;
use crate::logs::{LineScan, LineSet};
use crate::records::{scan_chunks, Column, Key, Records, Rows};
use crate::syntax::{lines_of, Syntax};
use crate::workspace::Workspace;

/// How many lines of the start of a file are looked at to find out the
/// columns of a table whose syntax does not list them.
const SAMPLE_LINES: usize = 200;
/// How many of the most frequent values of a column are given.
const TOP_VALUES: usize = 12;

/// What the interface learns when it opens a table.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableInfo {
    /// See `LinesInfo::stamp`.
    pub stamp: String,
    /// The version of the syntax (`Syntax::version`).
    pub version: String,
    /// How many rows the table has, and how many lines of the file they
    /// cover.
    pub rows: u64,
    pub lines: u64,
    pub columns: Vec<Column>,
    /// One sentence for each thing in the `record` part of the syntax
    /// that cannot be used.
    pub problems: Vec<String>,
}

/// How a filter compares the value of a row with its own value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Op {
    /// The value is exactly the text.
    Is,
    IsNot,
    /// The value holds the text. Capital and small letters count as the
    /// same.
    Contains,
    Excludes,
    /// The value is greater, or less. Two values that read as numbers are
    /// compared as numbers, and two texts by their letters. A number and
    /// a text are not compared, and the row is then left out.
    Greater,
    Less,
}

/// One filter of a table: the rows whose value in column `column`
/// compares to `value` as `op` says.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableFilter {
    pub column: usize,
    pub op: Op,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableSort {
    pub column: usize,
    #[serde(default)]
    pub descending: bool,
}

/// Which rows of a table are shown, and in which order.
///   - A row is shown when every filter of `filters` lets it through.
///   - With `search`, a row is shown only when its first line holds that
///     text. Capital and small letters count as the same.
///   - The rows are in the order of the file, or ordered by `sort`. Rows
///     without a value in the column of `sort` come last.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableView {
    pub sort: Option<TableSort>,
    #[serde(default)]
    pub filters: Vec<TableFilter>,
    #[serde(default)]
    pub search: String,
}

/// One row of a table.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableRow {
    /// The number of the row in the table without filters and in the
    /// order of the file, counted from 0.
    pub row: u64,
    /// The number of its first line in the file, counted from 1.
    pub line: u64,
    /// How many more lines the entry of the log has after its first.
    pub more: u64,
    /// The value of each column. Empty where the line has none.
    pub cells: Vec<String>,
}

/// Some rows of a view of a table.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TablePage {
    /// How many rows the view shows.
    pub total: u64,
    pub rows: Vec<TableRow>,
    /// False when the reading was stopped because a later one was
    /// started. `total` is then 0 and `rows` is empty.
    pub done: bool,
}

/// The numbers of a column whose values read as numbers.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Numbers {
    /// How many values read as numbers.
    pub count: u64,
    pub min: f64,
    pub max: f64,
    pub mean: f64,
    /// The value that half of the values are not greater than, and the
    /// same for 95 and for 99 of 100 values.
    pub p50: f64,
    pub p95: f64,
    pub p99: f64,
}

/// What a column holds in the rows of a view.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnStats {
    /// How many rows have a value in the column, and how many have none.
    pub count: u64,
    pub missing: u64,
    /// How many different values there are.
    pub distinct: u64,
    /// The values that most rows have, each with the number of its rows,
    /// the most frequent first.
    pub top: Vec<(String, u64)>,
    /// Set when at least one value reads as a number. A column of the
    /// type `time` has its numbers in milliseconds since 1970.
    pub numbers: Option<Numbers>,
    /// False when the reading was stopped because a later one was
    /// started.
    pub done: bool,
}

/// One entry of the log with all its lines.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableRecord {
    /// The number of its first line in the file, counted from 1.
    pub line: u64,
    /// The lines of the entry, divided by line feeds.
    pub text: String,
}

/// The table that was opened last.
struct KeptTable {
    path: PathBuf,
    stamp: String,
    version: String,
    /// The map of the file as it was when the table was opened.
    map: Arc<FileMap>,
    records: Records,
    rows: Rows,
    /// Reads the lines that start an entry, for a syntax with `start`.
    scan: LineScan,
    /// The view that was asked for last, and its rows in their order. The
    /// rows are `None` for a view that shows every row in the order of
    /// the file.
    view: Option<(TableView, Option<Vec<u32>>)>,
}

/// What the table of the log view keeps in the core for a file (see
/// `log_kept.rs`).
#[derive(Default)]
pub struct TableState {
    table: Mutex<Option<KeptTable>>,
    /// The number of the reading for `Workspace::table_rows` that was
    /// started last, and the same for `Workspace::table_stats`. The two
    /// count apart, so that asking for the numbers of a column does not
    /// stop the reading of the rows.
    ticket: AtomicU64,
    stats_ticket: AtomicU64,
}

impl TableState {
    /// Stops the readings that are running.
    pub(crate) fn stop(&self) {
        self.ticket.store(u64::MAX, AtomicOrdering::SeqCst);
        self.stats_ticket.store(u64::MAX, AtomicOrdering::SeqCst);
    }
}

fn no_table() -> AppError {
    AppError::new("no_table", "Open the table of this file first.")
}

/// The pattern that finds the text of `TableView::search` in a line, or
/// `None` for an empty text.
fn search_of(view: &TableView) -> Option<Regex> {
    if view.search.is_empty() {
        return None;
    }
    RegexBuilder::new(&regex::escape(&view.search))
        .case_insensitive(true)
        .build()
        .ok()
}

/// True when the filter lets a row with the value `value` through.
fn lets_through(
    records: &Records,
    filter: &TableFilter,
    value: Option<&str>,
) -> bool {
    let text = value.unwrap_or("");
    match filter.op {
        Op::Is => text == filter.value,
        Op::IsNot => text != filter.value,
        Op::Contains | Op::Excludes => {
            let holds =
                text.to_lowercase().contains(&filter.value.to_lowercase());
            holds == (filter.op == Op::Contains)
        }
        Op::Greater | Op::Less => {
            let mine = records.key_of(filter.column, value);
            let other = records.key_of(filter.column, Some(&filter.value));
            let same_kind = matches!(
                (&mine, &other),
                (Key::Number(_), Key::Number(_)) | (Key::Text(_), Key::Text(_))
            );
            let wanted = if filter.op == Op::Greater {
                Ordering::Greater
            } else {
                Ordering::Less
            };
            same_kind && mine.compare(&other) == wanted
        }
    }
}

/// True when the view shows the row whose first line is `line`.
fn shows(
    records: &Records,
    view: &TableView,
    search: &Option<Regex>,
    line: &[u8],
) -> bool {
    search.as_ref().is_none_or(|search| search.is_match(line))
        && view.filters.iter().all(|filter| {
            let value = records.cell(line, filter.column);
            lets_through(records, filter, value.as_deref())
        })
}

/// The value at the share `share` of `sorted`, which is in rising order
/// and not empty: the smallest value that at least that share of the
/// values is not greater than.
fn percentile(sorted: &[f64], share: f64) -> f64 {
    let rank = (share * sorted.len() as f64).ceil() as usize;
    sorted[rank.clamp(1, sorted.len()) - 1]
}

impl Workspace {
    /// Opens the table of a file with the `record` part of `syntax`, for
    /// the log view. `stamp` is the stamp `open_lines` gave for the file.
    ///
    /// The table covers the lines the file has now that end with a line
    /// feed. A table of the same file and the same syntax that is opened
    /// again takes in the lines that were added, and reads only those.
    pub fn table_open(
        &self,
        rel: &str,
        stamp: &str,
        syntax: &Syntax,
    ) -> Result<TableInfo> {
        let Some(record) = &syntax.record else {
            return Err(AppError::new(
                "no_record",
                "This syntax does not say how the lines of the log are \
                 divided into fields. Add a \"record\" part to it.",
            ));
        };
        let mut records = Records::parse(record)?;
        let path = self.resolve(rel)?;
        let state = self.log_kept(&path);
        let map = self.map_for(&path, stamp)?;
        let mut kept = state.table.table.lock().expect("the lock is whole");
        let same = kept.as_ref().is_some_and(|kept| {
            kept.path == path
                && kept.stamp == map.stamp()
                && kept.version == syntax.version
        });
        let (mut scan, mut starts) = match kept.take() {
            Some(kept) if same => (kept.scan, kept.rows.starts),
            _ => (LineScan::default(), None),
        };
        if syntax.joins_lines() {
            let set = starts.get_or_insert_with(LineSet::default);
            scan.advance(
                &map,
                &path,
                || false,
                |line| {
                    set.push(syntax.starts(line));
                },
            )?;
        }
        let first = map.read(&path, 0, None)?;
        let sample: Vec<&[u8]> =
            lines_of(first.text.as_bytes()).take(SAMPLE_LINES).collect();
        records.learn_columns(&sample);
        let rows = Rows {
            starts,
            lines: map.whole_lines(),
            header: records.header,
        };
        let info = TableInfo {
            stamp: map.stamp(),
            version: syntax.version.clone(),
            rows: rows.count(),
            lines: rows.lines,
            columns: records.columns.clone(),
            problems: records.problems.clone(),
        };
        *kept = Some(KeptTable {
            path,
            stamp: map.stamp(),
            version: syntax.version.clone(),
            map,
            records,
            rows,
            scan,
            view: None,
        });
        Ok(info)
    }

    /// The rows `first` to `first + count` of the view `view` of the
    /// table that `table_open` opened for this file, counted from 0.
    ///
    /// The rows of a view with a filter, a search or a sort are worked
    /// out by reading the whole file, and are kept until another view is
    /// asked for. `ticket` is a number the interface counts up for each
    /// reading it starts, and a reading stops when a later one has been
    /// started.
    pub fn table_rows(
        &self,
        rel: &str,
        view: &TableView,
        first: u64,
        count: u64,
        ticket: u64,
    ) -> Result<TablePage> {
        let path = self.resolve(rel)?;
        let state = self.log_kept(&path);
        state.table.ticket.fetch_max(ticket, AtomicOrdering::SeqCst);
        let mut kept = state.table.table.lock().expect("the lock is whole");
        let table = kept
            .as_mut()
            .filter(|table| table.path == path)
            .ok_or_else(no_table)?;
        if table.view.as_ref().is_none_or(|(of, _)| of != view) {
            let plain = view.sort.is_none()
                && view.filters.is_empty()
                && view.search.is_empty();
            let order = if plain {
                None
            } else {
                let superseded =
                    || state.table.ticket.load(AtomicOrdering::SeqCst) > ticket;
                match order_of(table, view, &superseded)? {
                    Some(order) => Some(order),
                    None => {
                        return Ok(TablePage {
                            total: 0,
                            rows: Vec::new(),
                            done: false,
                        })
                    }
                }
            };
            table.view = Some((view.clone(), order));
        }
        let order = &table.view.as_ref().expect("the view was kept").1;
        let total = match order {
            Some(order) => order.len() as u64,
            None => table.rows.count(),
        };
        let shown: Vec<u64> = (first..first.saturating_add(count).min(total))
            .map(|at| match order {
                Some(order) => u64::from(order[at as usize]),
                None => at,
            })
            .collect();
        let lines: Vec<u64> = shown
            .iter()
            .map(|row| table.rows.line_of(*row).unwrap_or(table.rows.lines))
            .collect();
        let texts = table.map.texts_of(&table.path, &lines)?;
        let rows = shown
            .into_iter()
            .zip(lines)
            .zip(texts)
            .map(|((row, line), text)| TableRow {
                row,
                line: line + 1,
                more: table.rows.end_of(row).saturating_sub(line + 1),
                cells: table.records.cells(text.as_bytes()),
            })
            .collect();
        Ok(TablePage {
            total,
            rows,
            done: true,
        })
    }

    /// What column `column` holds in the rows that the view `view` shows,
    /// for the table that `table_open` opened for this file. The whole
    /// file is read. `ticket` works as in `table_rows`.
    pub fn table_stats(
        &self,
        rel: &str,
        view: &TableView,
        column: usize,
        ticket: u64,
    ) -> Result<ColumnStats> {
        let path = self.resolve(rel)?;
        let state = self.log_kept(&path);
        state
            .table
            .stats_ticket
            .fetch_max(ticket, AtomicOrdering::SeqCst);
        let kept = state.table.table.lock().expect("the lock is whole");
        let table = kept
            .as_ref()
            .filter(|table| table.path == path)
            .ok_or_else(no_table)?;
        let search = search_of(view);
        let records = &table.records;
        let superseded =
            || state.table.stats_ticket.load(AtomicOrdering::SeqCst) > ticket;
        // For each chunk: how many rows have each value, the values that
        // read as numbers, and how many rows have no value.
        type Part = (HashMap<String, u64>, Vec<f64>, u64);
        let parts = scan_chunks(
            &table.map,
            &table.path,
            &table.rows,
            &superseded,
            &|rows| -> Part {
                let mut part: Part = Default::default();
                for (_, line) in rows {
                    if !shows(records, view, &search, line) {
                        continue;
                    }
                    let value = records.cell(line, column);
                    match records.key_of(column, value.as_deref()) {
                        Key::Missing => part.2 += 1,
                        key => {
                            if let Key::Number(number) = key {
                                part.1.push(number);
                            }
                            let value = value.unwrap_or_default();
                            *part.0.entry(value).or_default() += 1;
                        }
                    }
                }
                part
            },
        )?;
        let Some(parts) = parts else {
            return Ok(ColumnStats {
                count: 0,
                missing: 0,
                distinct: 0,
                top: Vec::new(),
                numbers: None,
                done: false,
            });
        };
        let mut counts: HashMap<String, u64> = HashMap::new();
        let mut numbers = Vec::new();
        let mut missing = 0;
        for (of_chunk, more, none) in parts {
            for (value, count) in of_chunk {
                *counts.entry(value).or_default() += count;
            }
            numbers.extend(more);
            missing += none;
        }
        let count = counts.values().sum();
        let distinct = counts.len() as u64;
        let mut top: Vec<(String, u64)> = counts.into_iter().collect();
        top.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        top.truncate(TOP_VALUES);
        numbers.sort_by(f64::total_cmp);
        let numbers = (!numbers.is_empty()).then(|| Numbers {
            count: numbers.len() as u64,
            min: numbers[0],
            max: numbers[numbers.len() - 1],
            mean: numbers.iter().sum::<f64>() / numbers.len() as f64,
            p50: percentile(&numbers, 0.50),
            p95: percentile(&numbers, 0.95),
            p99: percentile(&numbers, 0.99),
        });
        Ok(ColumnStats {
            count,
            missing,
            distinct,
            top,
            numbers,
            done: true,
        })
    }

    /// The entry of the log that is row `row` of the table that
    /// `table_open` opened for this file, with all its lines. `row` is
    /// `TableRow::row`.
    pub fn table_record(&self, rel: &str, row: u64) -> Result<TableRecord> {
        let path = self.resolve(rel)?;
        let state = self.log_kept(&path);
        let kept = state.table.table.lock().expect("the lock is whole");
        let table = kept
            .as_ref()
            .filter(|table| table.path == path)
            .ok_or_else(no_table)?;
        let first = table.rows.line_of(row).ok_or_else(|| {
            AppError::new("no_row", "The table has no such row.")
        })?;
        let lines: Vec<u64> = (first..table.rows.end_of(row)).collect();
        let texts = table.map.texts_of(&table.path, &lines)?;
        Ok(TableRecord {
            line: first + 1,
            text: texts.join("\n"),
        })
    }
}

/// The rows the view `view` shows of `table`, in their order. `None` when
/// `superseded` answered true while the file was read.
fn order_of(
    table: &KeptTable,
    view: &TableView,
    superseded: &(impl Fn() -> bool + Sync),
) -> Result<Option<Vec<u32>>> {
    let search = search_of(view);
    let records = &table.records;
    let sort = view.sort.as_ref();
    let parts = scan_chunks(
        &table.map,
        &table.path,
        &table.rows,
        superseded,
        &|rows| -> Vec<(u32, Key)> {
            rows.filter(|(_, line)| shows(records, view, &search, line))
                .map(|(row, line)| {
                    let key = match sort {
                        Some(sort) => {
                            let value = records.cell(line, sort.column);
                            records.key_of(sort.column, value.as_deref())
                        }
                        None => Key::Missing,
                    };
                    (row as u32, key)
                })
                .collect()
        },
    )?;
    let Some(parts) = parts else {
        return Ok(None);
    };
    let mut found: Vec<(u32, Key)> = parts.into_iter().flatten().collect();
    if let Some(sort) = sort {
        // The sort keeps rows with the same value in the order of the
        // file. A row without a value comes last in both directions.
        found.sort_by(|(_, a), (_, b)| match (a, b) {
            (Key::Missing, Key::Missing) => Ordering::Equal,
            (Key::Missing, _) => Ordering::Greater,
            (_, Key::Missing) => Ordering::Less,
            _ if sort.descending => b.compare(a),
            _ => a.compare(b),
        });
    }
    Ok(Some(found.into_iter().map(|(row, _)| row).collect()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Write;

    const SYNTAX: &str = r#"
name = "Shop log"
start = '^\d{4}-'

[[rule]]
name = "error"
match = 'ERROR'
style = "error"

[record]
pattern = '^(?P<time>\S+ \S+) (?P<level>\w+)\s+(?P<ms>\d+)ms (?P<message>.*)$'

[[record.field]]
name = "time"
type = "time"
"#;

    fn log() -> String {
        let mut text = String::new();
        for at in 0..1000u32 {
            let level = match at % 10 {
                0 => "ERROR",
                5 => "WARN",
                _ => "INFO",
            };
            text.push_str(&format!(
                "2026-12-05 10:{:02}:{:02} {level} {}ms request {at}\n",
                at / 60,
                at % 60,
                (at * 37) % 1000
            ));
            if at == 10 {
                text.push_str("\tat run (a.go:1)\n\tat main (a.go:9)\n");
            }
        }
        text
    }

    fn view() -> TableView {
        TableView::default()
    }

    #[test]
    fn a_table_shows_the_entries_of_a_log_as_rows_with_fields() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("shop.log"), log()).unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        let syntax = Syntax::parse(SYNTAX).unwrap();
        let info = ws.open_lines("shop.log").unwrap();
        let table = ws.table_open("shop.log", &info.stamp, &syntax).unwrap();
        assert_eq!((table.rows, table.lines), (1000, 1002));
        let names: Vec<&str> =
            table.columns.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, ["time", "level", "ms", "message"]);

        let page = ws.table_rows("shop.log", &view(), 10, 2, 1).unwrap();
        assert_eq!((page.total, page.done), (1000, true));
        assert_eq!(
            page.rows[0].cells,
            ["2026-12-05 10:00:10", "ERROR", "370", "request 10"]
        );
        // The entry has two more lines, and the next row is after them.
        assert_eq!((page.rows[0].line, page.rows[0].more), (11, 2));
        assert_eq!((page.rows[1].row, page.rows[1].line), (11, 14));
        let record = ws.table_record("shop.log", 10).unwrap();
        assert_eq!(record.line, 11);
        assert!(record.text.ends_with("\tat main (a.go:9)"));
        assert_eq!(record.text.lines().count(), 3);
    }

    #[test]
    fn a_view_filters_searches_and_sorts_the_rows() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("shop.log"), log()).unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        let syntax = Syntax::parse(SYNTAX).unwrap();
        let info = ws.open_lines("shop.log").unwrap();
        ws.table_open("shop.log", &info.stamp, &syntax).unwrap();
        let filter = |column, op, value: &str| TableFilter {
            column,
            op,
            value: value.to_string(),
        };

        let mut errors = view();
        errors.filters = vec![filter(1, Op::Is, "ERROR")];
        let page = ws.table_rows("shop.log", &errors, 0, 3, 1).unwrap();
        assert_eq!(page.total, 100);
        let rows: Vec<u64> = page.rows.iter().map(|row| row.row).collect();
        assert_eq!(rows, [0, 10, 20]);

        // Slow requests that are no errors, the slowest first.
        let mut slow = view();
        slow.filters =
            vec![filter(2, Op::Greater, "990"), filter(1, Op::IsNot, "ERROR")];
        slow.sort = Some(TableSort {
            column: 2,
            descending: true,
        });
        let page = ws.table_rows("shop.log", &slow, 0, 100, 2).unwrap();
        let ms: Vec<&str> =
            page.rows.iter().map(|row| row.cells[2].as_str()).collect();
        assert_eq!(
            ms,
            ["999", "998", "997", "996", "995", "994", "993", "992", "991"]
        );

        // Numbers are ordered as numbers, and not by their digits.
        let mut fast = view();
        fast.sort = Some(TableSort {
            column: 2,
            descending: false,
        });
        let page = ws.table_rows("shop.log", &fast, 0, 3, 3).unwrap();
        let ms: Vec<&str> =
            page.rows.iter().map(|row| row.cells[2].as_str()).collect();
        assert_eq!(ms, ["0", "1", "2"]);

        let mut found = view();
        found.search = "REQUEST 99".to_string();
        found.filters = vec![filter(3, Op::Contains, "9")];
        let page = ws.table_rows("shop.log", &found, 0, 100, 4).unwrap();
        assert_eq!(page.total, 11);
        // A reading that an earlier call started is stopped.
        let late = ws.table_rows("shop.log", &errors, 0, 3, 1).unwrap();
        assert!(!late.done);
    }

    #[test]
    fn the_numbers_of_a_column_are_counted_over_the_rows_of_a_view() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("shop.log"), log()).unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        let syntax = Syntax::parse(SYNTAX).unwrap();
        let info = ws.open_lines("shop.log").unwrap();
        ws.table_open("shop.log", &info.stamp, &syntax).unwrap();

        let levels = ws.table_stats("shop.log", &view(), 1, 1).unwrap();
        assert_eq!(
            (levels.count, levels.missing, levels.distinct),
            (1000, 0, 3)
        );
        assert_eq!(
            levels.top,
            [
                ("INFO".to_string(), 800),
                ("ERROR".to_string(), 100),
                ("WARN".to_string(), 100)
            ]
        );
        assert_eq!(levels.numbers, None);

        let ms = ws.table_stats("shop.log", &view(), 2, 2).unwrap();
        let numbers = ms.numbers.unwrap();
        assert_eq!(
            (numbers.count, numbers.min, numbers.max),
            (1000, 0.0, 999.0)
        );
        assert_eq!(
            (numbers.p50, numbers.p95, numbers.p99),
            (499.0, 949.0, 989.0)
        );
        assert_eq!(numbers.mean, 499.5);
    }

    #[test]
    fn a_table_that_is_opened_again_takes_in_the_lines_that_were_added() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("shop.log");
        fs::write(&path, log()).unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        let syntax = Syntax::parse(SYNTAX).unwrap();
        let info = ws.open_lines("shop.log").unwrap();
        ws.table_open("shop.log", &info.stamp, &syntax).unwrap();

        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(
            b"2026-12-05 11:00:00 INFO 5ms added\n\tmore\nunfinished",
        )
        .unwrap();
        drop(file);
        ws.open_lines("shop.log").unwrap();
        // The table that is open does not change.
        let page = ws.table_rows("shop.log", &view(), 999, 5, 1).unwrap();
        assert_eq!((page.total, page.rows.len()), (1000, 1));

        let read = ws.bytes_read_for_tests();
        let again = ws.table_open("shop.log", &info.stamp, &syntax).unwrap();
        // The line without a line feed is not in the table yet.
        assert_eq!((again.rows, again.lines), (1001, 1004));
        // The lines that were added, the checks of the file, and the
        // first chunk for the columns.
        assert!(ws.bytes_read_for_tests() - read < 80_000);
        let page = ws.table_rows("shop.log", &view(), 1000, 5, 2).unwrap();
        assert_eq!(page.rows[0].cells[3], "added");
        assert_eq!(page.rows[0].more, 1);
    }

    #[test]
    fn every_syntax_that_ships_with_the_app_has_a_record_that_can_be_used() {
        for (id, text) in crate::syntax::BUNDLED {
            let syntax = Syntax::parse(text).unwrap();
            let record = syntax.record.as_ref().expect(id);
            let records = Records::parse(record).unwrap();
            assert!(records.problems.is_empty(), "{id}");
        }
        let access = Syntax::parse(crate::syntax::BUNDLED[1].1).unwrap();
        let records = Records::parse(access.record.as_ref().unwrap()).unwrap();
        let line = b"10.0.0.1 - ann [05/Dec/2026:13:27:05 +0000] \
                     \"GET /items?page=2 HTTP/1.1\" 503 512";
        assert_eq!(
            records.cells(line),
            [
                "10.0.0.1",
                "ann",
                "05/Dec/2026:13:27:05 +0000",
                "GET",
                "/items?page=2",
                "503",
                "512",
                "",
                ""
            ]
        );
    }

    #[test]
    fn a_table_of_json_lines_and_of_a_file_with_a_header() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("a.jsonl"),
            "{\"level\":\"info\",\"ms\":12}\n{\"level\":\"error\",\"ms\":7}\n",
        )
        .unwrap();
        fs::write(dir.path().join("a.csv"), "name,ms\nx,12\ny,7\n").unwrap();
        let ws = Workspace::open(dir.path()).unwrap();

        let json = Syntax::parse("[record]\nkind = \"json\"").unwrap();
        let info = ws.open_lines("a.jsonl").unwrap();
        let table = ws.table_open("a.jsonl", &info.stamp, &json).unwrap();
        assert_eq!(table.rows, 2);
        let page = ws.table_rows("a.jsonl", &view(), 0, 5, 1).unwrap();
        assert_eq!(page.rows[1].cells, ["error", "7"]);

        let csv =
            Syntax::parse("[record]\nkind = \"delimited\"\nheader = true")
                .unwrap();
        let info = ws.open_lines("a.csv").unwrap();
        let table = ws.table_open("a.csv", &info.stamp, &csv).unwrap();
        assert_eq!(table.rows, 2);
        let mut sorted = view();
        sorted.sort = Some(TableSort {
            column: 1,
            descending: false,
        });
        let page = ws.table_rows("a.csv", &sorted, 0, 5, 2).unwrap();
        assert_eq!(page.rows[0].cells, ["y", "7"]);
        assert_eq!(page.rows[0].line, 3);

        let none = Syntax::parse("name = \"x\"").unwrap();
        let error = ws.table_open("a.csv", &info.stamp, &none).unwrap_err();
        assert_eq!(error.code, "no_record");
    }
}
