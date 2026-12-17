//! The log view: the filter that shows only the lines that match a
//! pattern, and the marks beside the scroll bar for the lines a syntax
//! paints as errors and warnings.
//!
//! Both look at every line of a file, which can be gigabytes long, so both
//! are made to read each line once.
//!   - What was found is kept as one bit for each line ([`LineSet`]).
//!   - A log file is only added to at its end. When it has grown, only
//!     the lines that were added are read ([`LineScan`]), and the bits of
//!     the lines before them stay as they are.
//!   - The last line of a file can have no line feed yet. Such a line can
//!     still become longer, so it is looked at again every time and its
//!     answer is kept apart from the bits.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use regex::bytes::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};

use crate::error::{AppError, Result};
use crate::lines::FileMap;
use crate::syntax::{lines_of, Syntax};
use crate::workspace::Workspace;

/// How many lines one entry of [`LineSet::before`] stands for.
const BLOCK_LINES: u64 = 4096;

/// A set of lines of a file: one bit for each line, in the order of the
/// file. Lines are counted from 0.
#[derive(Debug, Clone, Default)]
pub struct LineSet {
    /// Bit `n % 64` of `words[n / 64]` is 1 when line `n` is in the set.
    words: Vec<u64>,
    /// How many lines have a bit.
    len: u64,
    /// How many lines are in the set.
    ones: u64,
    /// `before[k]` is how many lines in front of line `k * BLOCK_LINES`
    /// are in the set. With it, the place of a line in the set is found
    /// without counting the bits of the whole file.
    before: Vec<u64>,
}

impl LineSet {
    /// Adds the next line of the file: in the set when `inside` is true.
    pub fn push(&mut self, inside: bool) {
        if self.len.is_multiple_of(BLOCK_LINES) {
            self.before.push(self.ones);
        }
        if self.len.is_multiple_of(64) {
            self.words.push(0);
        }
        if inside {
            let last = self.words.len() - 1;
            self.words[last] |= 1 << (self.len % 64);
            self.ones += 1;
        }
        self.len += 1;
    }

    /// How many lines have a bit.
    pub fn len(&self) -> u64 {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// How many lines are in the set.
    pub fn ones(&self) -> u64 {
        self.ones
    }

    pub fn contains(&self, line: u64) -> bool {
        line < self.len
            && self.words[(line / 64) as usize] >> (line % 64) & 1 == 1
    }

    /// How many lines in front of `line` are in the set. A `line` past
    /// the last one gives the size of the set.
    pub fn rank(&self, line: u64) -> u64 {
        if line >= self.len {
            return self.ones;
        }
        let block = line / BLOCK_LINES;
        let mut count = self.before[block as usize];
        let first = (block * BLOCK_LINES / 64) as usize;
        let last = (line / 64) as usize;
        for word in &self.words[first..last] {
            count += u64::from(word.count_ones());
        }
        let within = self.words[last] & ((1u64 << (line % 64)) - 1);
        count + u64::from(within.count_ones())
    }

    /// The line that is number `nth` of the set, counted from 0, or
    /// `None` when the set has fewer lines.
    pub fn select(&self, nth: u64) -> Option<u64> {
        if nth >= self.ones {
            return None;
        }
        let block = self.before.partition_point(|count| *count <= nth) - 1;
        let mut left = nth - self.before[block];
        let first = block * (BLOCK_LINES / 64) as usize;
        for (at, word) in self.words[first..].iter().enumerate() {
            let here = u64::from(word.count_ones());
            if left >= here {
                left -= here;
                continue;
            }
            let mut word = *word;
            for _ in 0..left {
                word &= word - 1;
            }
            let line = (first + at) as u64 * 64;
            return Some(line + u64::from(word.trailing_zeros()));
        }
        None
    }
}

/// The lines of a file that end with a line feed, read from where the
/// reading stopped the last time.
#[derive(Debug, Clone, Default)]
pub struct LineScan {
    /// The byte of the file after the last line that was read.
    pub read_to: u64,
}

impl LineScan {
    /// Calls `each` with every line of the file at `path` that ends with
    /// a line feed and was not read yet, without its line feed. `map` is
    /// the map of the file as it is now.
    ///
    /// `superseded` is asked before every chunk. When it answers true the
    /// reading stops and the answer is false. The lines that were read
    /// until then count as read, so the next call goes on after them.
    pub fn advance(
        &mut self,
        map: &FileMap,
        path: &Path,
        superseded: impl Fn() -> bool,
        mut each: impl FnMut(&[u8]),
    ) -> Result<bool> {
        self.advance_chunks(map, path, superseded, |bytes| {
            for line in lines_of(bytes) {
                each(line);
            }
        })
    }

    /// As `advance`, but `each` is called once for every chunk of the
    /// file, with the lines of the chunk as they are in the file. Every
    /// line in them ends with a line feed.
    pub fn advance_chunks(
        &mut self,
        map: &FileMap,
        path: &Path,
        superseded: impl Fn() -> bool,
        mut each: impl FnMut(&[u8]),
    ) -> Result<bool> {
        let mut stopped = false;
        let mut read_to = self.read_to;
        map.each_whole_lines(path, read_to, |bytes, end| {
            if superseded() {
                stopped = true;
                return false;
            }
            each(bytes);
            read_to = end;
            true
        })?;
        self.read_to = read_to;
        Ok(!stopped)
    }
}

/// Adds every line of `bytes` to `shown`: in the set when the line holds a
/// place that `pattern` matches, or, with `invert`, when it holds none.
/// `bytes` are whole lines, each with its line feed.
///
/// The pattern is looked for in all of `bytes` at once, which is much
/// faster than asking for every line whether it matches, because most
/// lines of a log hold no match and are never looked at alone.
///   - A line in which no match starts does not match.
///   - A line in which a match starts and ends matches.
///   - A match that starts in a line and ends after it, or in the
///     carriage return and the line feed that end the line, is not a
///     match of that line. That line is then asked alone.
fn mark_lines(
    pattern: &Regex,
    bytes: &[u8],
    invert: bool,
    shown: &mut LineSet,
) {
    // The byte at which the first line starts that has no bit yet.
    let mut pending = 0;
    while pending < bytes.len() {
        let found = pattern
            .find_at(bytes, pending)
            .filter(|found| found.start() < bytes.len());
        let Some(found) = found else { break };
        let start = memchr::memrchr(b'\n', &bytes[..found.start()])
            .map_or(0, |feed| feed + 1);
        let end = memchr::memchr(b'\n', &bytes[found.start()..])
            .map_or(bytes.len(), |feed| found.start() + feed);
        for _ in memchr::memchr_iter(b'\n', &bytes[pending..start]) {
            shown.push(invert);
        }
        // The line without its line feed, and without the carriage
        // return in front of the line feed.
        let mut text_end = end;
        if text_end > start && bytes[text_end - 1] == b'\r' {
            text_end -= 1;
        }
        let matches = found.end() <= text_end
            || pattern.is_match(&bytes[start..text_end]);
        shown.push(matches != invert);
        pending = end + 1;
    }
    if pending < bytes.len() {
        for _ in memchr::memchr_iter(b'\n', &bytes[pending..]) {
            shown.push(invert);
        }
    }
}

/// What the filter of the log view looks for.
///   - `query` is a text, or a pattern in the notation of the `regex`
///     crate when `regex` is true.
///   - Capital and small letters count as the same unless `match_case` is
///     true.
///   - With `invert`, the lines that do not match are shown.
///   - With kinds in `levels`, only lines that the syntax of the file
///     paints as one of those kinds are shown: the lines whose rule has
///     the style `error` for [`MarkKind::Error`], and the style `warn`
///     for [`MarkKind::Warn`]. A line that goes on with an entry of the
///     log above it has the kind of that entry. Such a line is shown
///     when it has one of the kinds and `query` lets it through. An
///     empty `query` lets every line through.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilterSpec {
    pub query: String,
    #[serde(default)]
    pub regex: bool,
    #[serde(default)]
    pub match_case: bool,
    #[serde(default)]
    pub invert: bool,
    #[serde(default)]
    pub levels: Vec<MarkKind>,
}

impl FilterSpec {
    /// The pattern that finds what the filter looks for in a line. Fails
    /// with the reason of the `regex` crate for a pattern it cannot read.
    ///
    /// The pattern is also used on many lines at once (`mark_lines`), so
    /// `^` and `$` stand for the start and the end of any line, also of a
    /// line that ends with a carriage return and a line feed.
    pub fn pattern(&self) -> Result<Regex> {
        let source = if self.regex {
            self.query.clone()
        } else {
            regex::escape(&self.query)
        };
        RegexBuilder::new(&source)
            .case_insensitive(!self.match_case)
            .multi_line(true)
            .crlf(true)
            .build()
            .map_err(|error| {
                AppError::new("bad_filter", "This pattern cannot be read.")
                    .with_detail(error)
            })
    }
}

/// What the log view learns when it filters a file.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilterSummary {
    /// See `LinesInfo::stamp`.
    pub stamp: String,
    /// How many lines the filter shows.
    pub total: u64,
    /// How many lines the file has.
    pub lines: u64,
    /// False when the filter was stopped because a later one was started.
    /// `total` then counts only the lines that were read.
    pub done: bool,
}

/// One line the filter shows.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilterRow {
    /// The number of the line in the file, counted from 1.
    pub line: u64,
    /// The line without its line feed.
    pub text: String,
    /// The places of the line that match: the column of the first
    /// character of each and the column after its last, in UTF-16 code
    /// units. Empty for a filter with `invert`.
    pub spans: Vec<(u32, u32)>,
    /// With a syntax: the number of the rule that gives the line its
    /// style, or 0, and the places inside the line that rules paint, each
    /// with the column of its first character, the column after its last,
    /// and the number of its rule (see `syntax::Painted`). The line is
    /// painted by itself, so a line that goes on with an entry of the log
    /// above it does not have the style of that entry here.
    pub rule: u16,
    pub paint: Vec<(u32, u32, u16)>,
}

/// The lines the filter found, kept until another file or another filter
/// is asked for.
struct KeptFilter {
    path: PathBuf,
    stamp: String,
    spec: FilterSpec,
    pattern: Regex,
    scan: LineScan,
    /// The lines that end with a line feed and that the filter shows.
    shown: LineSet,
    /// True when the last line of the file has no line feed yet and the
    /// filter shows it.
    unfinished: bool,
    /// For a filter with `levels`: the version of the syntax
    /// (`Syntax::version`), and the rule of the entry of the log that the
    /// next line goes on with when it does not start an entry itself (see
    /// `Syntax::rule_of`).
    version: Option<String>,
    current: u16,
}

impl KeptFilter {
    /// How many lines the filter shows.
    fn total(&self) -> u64 {
        self.shown.ones() + u64::from(self.unfinished)
    }

    /// The line that row `row` of the filtered view shows, counted from 0.
    fn line_of(&self, row: u64) -> Option<u64> {
        match self.shown.select(row) {
            Some(line) => Some(line),
            None if self.unfinished && row == self.shown.ones() => {
                Some(self.shown.len())
            }
            None => None,
        }
    }
}

/// The kinds of lines that get a mark beside the scroll bar.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MarkKind {
    Error,
    Warn,
}

impl MarkKind {
    /// The kind of a line whose rule is number `rule` of `syntax`,
    /// counted from 1, or `None` when that rule has neither the style
    /// `error` nor the style `warn`, or `rule` is 0.
    fn of_rule(syntax: &Syntax, rule: u16) -> Option<MarkKind> {
        let paint = syntax.paints.get(rule.checked_sub(1)? as usize)?;
        match paint.style.as_str() {
            "error" => Some(MarkKind::Error),
            "warn" => Some(MarkKind::Warn),
            _ => None,
        }
    }
}

/// Where in a file the lines are that a syntax paints as errors and as
/// warnings, for the marks beside the scroll bar of the log view.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogMarks {
    /// See `LinesInfo::stamp`.
    pub stamp: String,
    /// The version of the syntax (`Syntax::version`).
    pub version: String,
    /// How many lines are painted as errors, and how many as warnings.
    pub errors: u64,
    pub warnings: u64,
    /// The file is divided into [`MARK_PARTS`] parts of the same number
    /// of lines. Each entry is a part that holds such a line: its number
    /// counted from 0, and the kind of its mark. A part with errors and
    /// warnings has the mark of an error.
    pub parts: Vec<(u32, MarkKind)>,
    /// For each rule of the syntax that can be used (`Syntax::paints`),
    /// in their order: how many lines have the style of that rule.
    pub rules: Vec<u64>,
    /// The number of the last line that is painted as an error, counted
    /// from 1, and the same for a warning. `None` when there is none.
    pub last_error: Option<u64>,
    pub last_warning: Option<u64>,
    /// False when the reading was stopped because a later one was
    /// started.
    pub done: bool,
}

/// How many parts a file is divided into for [`LogMarks::parts`].
pub const MARK_PARTS: u64 = 1000;

/// The lines a syntax paints as errors and warnings, kept until another
/// file or another syntax is asked for.
struct KeptMarks {
    path: PathBuf,
    stamp: String,
    version: String,
    scan: LineScan,
    errors: LineSet,
    warnings: LineSet,
    /// How many lines have the style of each rule (`LogMarks::rules`).
    rules: Vec<u64>,
    /// The rule of the entry of the log that the next line goes on with
    /// when it does not start an entry itself (see `Syntax::rule_of`).
    current: u16,
}

/// What the log view keeps in the core for a file it shows (see
/// `log_kept.rs`).
#[derive(Default)]
pub struct LogState {
    filter: Mutex<Option<KeptFilter>>,
    /// The number of the filter that was started last (see
    /// `Workspace::filter_lines`).
    filter_ticket: AtomicU64,
    marks: Mutex<Option<KeptMarks>>,
    marks_ticket: AtomicU64,
}

impl LogState {
    /// Stops the readings that are running.
    pub(crate) fn stop(&self) {
        self.filter_ticket.store(u64::MAX, Ordering::SeqCst);
        self.marks_ticket.store(u64::MAX, Ordering::SeqCst);
    }
}

/// What an agent is told about a log file before it reads any of it.
#[derive(Debug, Clone)]
pub struct LogOverview {
    pub bytes: u64,
    pub lines: u64,
    /// The first and the last lines of the file, at most `EDGE_LINES` of
    /// each. A file with fewer lines has all of them in `first`.
    pub first: Vec<String>,
    pub last: Vec<String>,
}

/// How many lines of the start and of the end of a file an overview has.
const EDGE_LINES: u64 = 5;
/// The most characters of one line that an agent is given. A longer line
/// is cut there and marked with "…".
const AGENT_LINE_CHARS: usize = 400;

/// `text`, cut after `AGENT_LINE_CHARS` characters.
fn for_agent(text: &str) -> String {
    match text.char_indices().nth(AGENT_LINE_CHARS) {
        Some((end, _)) => format!("{}…", &text[..end]),
        None => text.to_string(),
    }
}

impl LogOverview {
    /// The overview as the text an agent reads.
    pub fn text(&self, rel: &str) -> String {
        let numbered = |from: u64, lines: &[String]| -> String {
            lines
                .iter()
                .enumerate()
                .map(|(at, line)| format!("{}\t{line}\n", from + at as u64))
                .collect()
        };
        let mut text = format!(
            "{rel} has {} lines and {} bytes.\nIts first lines:\n{}",
            self.lines,
            self.bytes,
            numbered(1, &self.first)
        );
        if !self.last.is_empty() {
            let from = self.lines + 1 - self.last.len() as u64;
            text.push_str(&format!(
                "Its last lines:\n{}",
                numbered(from, &self.last)
            ));
        }
        text
    }
}

/// The lines of a file that match a pattern, as an agent is given them.
#[derive(Debug, Clone)]
pub struct LogFound {
    /// How many lines of the file match, and how many lines it has.
    pub total: u64,
    pub lines: u64,
    /// The first of the matching lines from the line that was asked for
    /// on: the number of each, counted from 1, and its text.
    pub rows: Vec<(u64, String)>,
    /// The number of the next matching line after `rows`, when there is
    /// one.
    pub next: Option<u64>,
    /// The file in `parts` parts of the same number of lines: the number
    /// of the first line of each part, the text of that line, and how many
    /// lines of the part match.
    pub parts: Vec<(u64, String, u64)>,
}

/// How many UTF-16 code units the text in `bytes` has.
fn utf16_len(bytes: &[u8]) -> u32 {
    if bytes.is_ascii() {
        return bytes.len() as u32;
    }
    String::from_utf8_lossy(bytes).encode_utf16().count() as u32
}

impl Workspace {
    /// Finds the lines of a file that the filter `spec` shows, for the
    /// log view. `stamp` is the stamp `open_lines` gave for the file.
    ///
    /// The lines that were found are kept. For the same filter of a file
    /// that was only added to since, only the lines that were added are
    /// read.
    ///
    /// `syntax` is the syntax of the file. A filter with
    /// `FilterSpec::levels` needs it, and fails without it. Any other
    /// filter does not use it.
    ///
    /// `ticket` is a number the interface counts up for each filter it
    /// starts. The reading stops when a filter with a greater number has
    /// been started, so that typing a word does not leave one reading of
    /// a large file running for each letter.
    pub fn filter_lines(
        &self,
        rel: &str,
        stamp: &str,
        spec: &FilterSpec,
        syntax: Option<&Syntax>,
        ticket: u64,
    ) -> Result<FilterSummary> {
        let pattern = spec.pattern()?;
        // The syntax that says which lines are errors and warnings, for a
        // filter with `levels`.
        let levels =
            match (spec.levels.is_empty(), syntax) {
                (true, _) => None,
                (false, Some(syntax)) => Some(syntax),
                (false, None) => return Err(AppError::new(
                    "bad_filter",
                    "Choose a syntax for this file to show only its errors \
                     or its warnings.",
                )),
            };
        let version = levels.map(|syntax| syntax.version.clone());
        let path = self.resolve(rel)?;
        let state = self.log_kept(&path);
        state.logs.filter_ticket.fetch_max(ticket, Ordering::SeqCst);
        let map = self.map_for(&path, stamp)?;
        let mut kept = state.logs.filter.lock().expect("the lock is whole");
        let same = kept.as_ref().is_some_and(|kept| {
            kept.path == path
                && kept.stamp == map.stamp()
                && kept.spec == *spec
                && kept.version == version
        });
        if !same {
            *kept = Some(KeptFilter {
                path: path.clone(),
                stamp: map.stamp(),
                spec: spec.clone(),
                pattern,
                scan: LineScan::default(),
                shown: LineSet::default(),
                unfinished: false,
                version,
                current: 0,
            });
        }
        let filter = kept.as_mut().expect("the filter was just kept");
        let KeptFilter {
            scan,
            shown,
            pattern,
            current,
            ..
        } = filter;
        let invert = spec.invert;
        // True when `query` lets the line through.
        let any_text = spec.query.is_empty();
        let text_shows =
            |line: &[u8]| any_text || pattern.is_match(line) != invert;
        let superseded =
            || state.logs.filter_ticket.load(Ordering::SeqCst) > ticket;
        let done = match levels {
            None => scan.advance_chunks(&map, &path, superseded, |bytes| {
                mark_lines(pattern, bytes, invert, shown);
            })?,
            // Which kind a line has depends on the lines in front of it,
            // so the lines are looked at one after the other.
            Some(syntax) => scan.advance(&map, &path, superseded, |line| {
                *current = syntax.rule_of(line, *current);
                let kind = MarkKind::of_rule(syntax, *current);
                shown.push(
                    kind.is_some_and(|kind| spec.levels.contains(&kind))
                        && text_shows(line),
                );
            })?,
        };
        filter.unfinished = match map.unfinished_line(&path)? {
            Some(line) if done => match levels {
                None => filter.pattern.is_match(&line) != invert,
                Some(syntax) => {
                    let rule = syntax.rule_of(&line, filter.current);
                    MarkKind::of_rule(syntax, rule)
                        .is_some_and(|kind| spec.levels.contains(&kind))
                        && (any_text
                            || filter.pattern.is_match(&line) != invert)
                }
            },
            _ => false,
        };
        Ok(FilterSummary {
            stamp: map.stamp(),
            total: filter.total(),
            lines: map.lines(),
            done,
        })
    }

    /// The rows `first` to `first + count` of the filtered view, counted
    /// from 0, as `filter_lines` found them for the same file and the
    /// same filter. Fewer rows are given when the view has fewer. No rows
    /// are given when `filter_lines` was called for another file or
    /// another filter since. With `syntax`, each row also says what the
    /// rules of that syntax paint in it.
    pub fn filter_rows(
        &self,
        rel: &str,
        stamp: &str,
        spec: &FilterSpec,
        first: u64,
        count: u64,
        syntax: Option<&Syntax>,
    ) -> Result<Vec<FilterRow>> {
        let path = self.resolve(rel)?;
        let map = self.map_for(&path, stamp)?;
        let state = self.log_kept(&path);
        let kept = state.logs.filter.lock().expect("the lock is whole");
        let Some(filter) = kept.as_ref().filter(|kept| {
            kept.path == path && kept.stamp == map.stamp() && kept.spec == *spec
        }) else {
            return Ok(Vec::new());
        };
        let lines: Vec<u64> = (first..first.saturating_add(count))
            .map_while(|row| filter.line_of(row))
            .collect();
        let texts = map.texts_of(&path, &lines)?;
        Ok(lines
            .into_iter()
            .zip(texts)
            .map(|(line, text)| {
                let spans = if spec.invert || spec.query.is_empty() {
                    Vec::new()
                } else {
                    let bytes = text.as_bytes();
                    filter
                        .pattern
                        .find_iter(bytes)
                        .filter(|found| found.start() < found.end())
                        .map(|found| {
                            (
                                utf16_len(&bytes[..found.start()]),
                                utf16_len(&bytes[..found.end()]),
                            )
                        })
                        .collect()
                };
                let painted = syntax
                    .map(|syntax| syntax.paint(text.as_bytes(), 0))
                    .unwrap_or_default();
                FilterRow {
                    line: line + 1,
                    rule: painted.lines.first().copied().unwrap_or(0),
                    paint: painted
                        .spans
                        .into_iter()
                        .map(|(_, start, end, rule)| (start, end, rule))
                        .collect(),
                    text,
                    spans,
                }
            })
            .collect())
    }

    /// The row of the filtered view that shows line `line`, counted from
    /// 1, or the first row after it when the filter does not show that
    /// line. Rows are counted from 0. `None` when `filter_lines` was
    /// called for another file or another filter since.
    pub fn filter_row_of(
        &self,
        rel: &str,
        spec: &FilterSpec,
        line: u64,
    ) -> Result<Option<u64>> {
        let path = self.resolve(rel)?;
        let state = self.log_kept(&path);
        let kept = state.logs.filter.lock().expect("the lock is whole");
        Ok(kept
            .as_ref()
            .filter(|kept| kept.path == path && kept.spec == *spec)
            .map(|kept| kept.shown.rank(line.saturating_sub(1))))
    }

    /// The size of a file and its first and last lines, for an agent that
    /// is asked about a log.
    pub fn log_overview(&self, rel: &str) -> Result<LogOverview> {
        let path = self.resolve(rel)?;
        let map = self.map_now(&path)?;
        let lines = map.lines();
        let first: Vec<u64> = (0..lines.min(EDGE_LINES)).collect();
        let last: Vec<u64> =
            (lines.saturating_sub(EDGE_LINES).max(EDGE_LINES)..lines).collect();
        let cut = |texts: Vec<String>| {
            texts.iter().map(|text| for_agent(text)).collect()
        };
        Ok(LogOverview {
            bytes: map.bytes(),
            lines,
            first: cut(map.texts_of(&path, &first)?),
            last: cut(map.texts_of(&path, &last)?),
        })
    }

    /// The lines `from` to `from + count` of a file, counted from 1, each
    /// with its number, for an agent that reads a part of a log.
    pub fn log_lines(
        &self,
        rel: &str,
        from: u64,
        count: u64,
    ) -> Result<Vec<(u64, String)>> {
        let path = self.resolve(rel)?;
        let map = self.map_now(&path)?;
        let first = from.max(1) - 1;
        let lines: Vec<u64> =
            (first..first.saturating_add(count).min(map.lines())).collect();
        let texts = map.texts_of(&path, &lines)?;
        Ok(lines
            .into_iter()
            .zip(texts)
            .map(|(line, text)| (line + 1, for_agent(&text)))
            .collect())
    }

    /// Searches a whole file for `pattern`, which is in the notation of
    /// the `regex` crate, for an agent that is asked about a log.
    ///   - `from` is the number of the line, counted from 1, from which
    ///     matching lines are given, and `limit` is the most of them.
    ///   - `parts` is how many parts of the same number of lines the file
    ///     is divided into for the count of matching lines in each.
    ///
    /// The file is read once for each call, and nothing is kept.
    pub fn log_search(
        &self,
        rel: &str,
        pattern: &str,
        from: u64,
        limit: usize,
        parts: u64,
    ) -> Result<LogFound> {
        let spec = FilterSpec {
            query: pattern.to_string(),
            regex: true,
            match_case: true,
            invert: false,
            levels: Vec::new(),
        };
        let pattern = spec.pattern()?;
        let path = self.resolve(rel)?;
        let map = self.map_now(&path)?;
        let mut found = LineSet::default();
        LineScan::default().advance_chunks(
            &map,
            &path,
            || false,
            |bytes| {
                mark_lines(&pattern, bytes, false, &mut found);
            },
        )?;
        if let Some(line) = map.unfinished_line(&path)? {
            found.push(pattern.is_match(&line));
        }
        let lines = found.len();
        let start = found.rank(from.max(1) - 1);
        let shown: Vec<u64> = (start..start + limit as u64)
            .map_while(|nth| found.select(nth))
            .collect();
        let next = found
            .select(start + shown.len() as u64)
            .filter(|_| shown.len() == limit)
            .map(|line| line + 1);
        let texts = map.texts_of(&path, &shown)?;
        let parts = parts.clamp(1, lines.max(1));
        let starts: Vec<u64> =
            (0..parts).map(|part| part * lines / parts).collect();
        let firsts = map.texts_of(&path, &starts)?;
        let counted = starts
            .iter()
            .zip(firsts)
            .enumerate()
            .map(|(part, (start, text))| {
                let end = starts.get(part + 1).copied().unwrap_or(lines);
                let count = found.rank(end) - found.rank(*start);
                (start + 1, for_agent(&text), count)
            })
            .collect();
        Ok(LogFound {
            total: found.ones(),
            lines,
            rows: shown
                .into_iter()
                .zip(texts)
                .map(|(line, text)| (line + 1, for_agent(&text)))
                .collect(),
            next,
            parts: counted,
        })
    }

    /// Where in a file the lines are that `syntax` paints as errors and
    /// as warnings: the lines whose rule has the style `error` or `warn`.
    /// `stamp` is the stamp `open_lines` gave for the file.
    ///
    /// What was found is kept. For a file that was only added to since,
    /// only the lines that were added are read. `ticket` works as in
    /// `filter_lines`.
    pub fn log_marks(
        &self,
        rel: &str,
        stamp: &str,
        syntax: &Syntax,
        ticket: u64,
    ) -> Result<LogMarks> {
        let path = self.resolve(rel)?;
        let state = self.log_kept(&path);
        state.logs.marks_ticket.fetch_max(ticket, Ordering::SeqCst);
        let map = self.map_for(&path, stamp)?;
        let mut kept = state.logs.marks.lock().expect("the lock is whole");
        let same = kept.as_ref().is_some_and(|kept| {
            kept.path == path
                && kept.stamp == map.stamp()
                && kept.version == syntax.version
        });
        if !same {
            *kept = Some(KeptMarks {
                path: path.clone(),
                stamp: map.stamp(),
                version: syntax.version.clone(),
                scan: LineScan::default(),
                errors: LineSet::default(),
                warnings: LineSet::default(),
                rules: vec![0; syntax.paints.len()],
                current: 0,
            });
        }
        let marks = kept.as_mut().expect("the marks were just kept");
        let KeptMarks {
            scan,
            errors,
            warnings,
            rules,
            current,
            ..
        } = marks;
        let superseded =
            || state.logs.marks_ticket.load(Ordering::SeqCst) > ticket;
        let done = scan.advance(&map, &path, superseded, |line| {
            *current = syntax.rule_of(line, *current);
            let kind = MarkKind::of_rule(syntax, *current);
            errors.push(kind == Some(MarkKind::Error));
            warnings.push(kind == Some(MarkKind::Warn));
            if let Some(count) = current
                .checked_sub(1)
                .and_then(|at| rules.get_mut(at as usize))
            {
                *count += 1;
            }
        })?;
        // The line of the file at which each part starts.
        let lines = marks.errors.len();
        let start_of = |part: u64| (part * lines).div_ceil(MARK_PARTS);
        // The number of the last line of a set, counted from 1.
        let last_of = |set: &LineSet| {
            set.select(set.ones().checked_sub(1)?).map(|line| line + 1)
        };
        let mut parts = Vec::new();
        for part in 0..MARK_PARTS {
            let (from, to) = (start_of(part), start_of(part + 1));
            let has =
                |set: &LineSet| to > from && set.rank(to) > set.rank(from);
            if has(&marks.errors) {
                parts.push((part as u32, MarkKind::Error));
            } else if has(&marks.warnings) {
                parts.push((part as u32, MarkKind::Warn));
            }
        }
        Ok(LogMarks {
            stamp: map.stamp(),
            version: syntax.version.clone(),
            errors: marks.errors.ones(),
            warnings: marks.warnings.ones(),
            parts,
            rules: marks.rules.clone(),
            last_error: last_of(&marks.errors),
            last_warning: last_of(&marks.warnings),
            done,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Write;

    #[test]
    fn a_line_set_finds_a_line_by_its_place_and_a_place_by_its_line() {
        let mut set = LineSet::default();
        let inside = |line: u64| line % 7 == 3 || line == 9000;
        for line in 0..20_000 {
            set.push(inside(line));
        }
        let all: Vec<u64> = (0..20_000).filter(|line| inside(*line)).collect();
        assert_eq!(set.ones(), all.len() as u64);
        for (nth, line) in all.iter().enumerate() {
            assert_eq!(set.select(nth as u64), Some(*line));
            assert_eq!(set.rank(*line), nth as u64);
            assert!(set.contains(*line));
        }
        assert_eq!(set.select(all.len() as u64), None);
        assert_eq!(set.rank(4), 1);
        assert_eq!(set.rank(50_000), all.len() as u64);
        assert!(!set.contains(4) && !set.contains(50_000));
        assert_eq!(LineSet::default().select(0), None);
    }

    fn log_of(lines: u64) -> String {
        (1..=lines)
            .map(|at| {
                let level = match at % 10 {
                    0 => "ERROR",
                    5 => "WARN",
                    _ => "INFO",
                };
                format!("2026-12-05 10:00:00 {level} item {at} é\n")
            })
            .collect()
    }

    fn spec(query: &str) -> FilterSpec {
        FilterSpec {
            query: query.to_string(),
            regex: false,
            match_case: false,
            invert: false,
            levels: Vec::new(),
        }
    }

    #[test]
    fn a_filter_shows_the_lines_that_match_and_reads_added_lines_only() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app.log");
        fs::write(&path, log_of(1000)).unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        let info = ws.open_lines("app.log").unwrap();
        let errors = spec("error");
        let found = ws
            .filter_lines("app.log", &info.stamp, &errors, None, 1)
            .unwrap();
        assert_eq!((found.total, found.lines, found.done), (100, 1000, true));
        let rows = ws
            .filter_rows("app.log", &info.stamp, &errors, 98, 10, None)
            .unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[1].line, 1000);
        assert_eq!(rows[1].text, "2026-12-05 10:00:00 ERROR item 1000 é");
        assert_eq!(rows[1].spans, [(20, 25)]);
        assert_eq!(
            ws.filter_row_of("app.log", &errors, 995).unwrap(),
            Some(99)
        );
        // Another filter has no rows of this one.
        assert!(ws
            .filter_rows("app.log", &info.stamp, &spec("warn"), 0, 10, None)
            .unwrap()
            .is_empty());

        // Lines are added, the last one without a line feed.
        let read = ws.bytes_read_for_tests();
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(b"x ERROR one\nfine\nan error with no line feed")
            .unwrap();
        drop(file);
        let grown = ws.open_lines("app.log").unwrap();
        assert_eq!(grown.stamp, info.stamp);
        let found = ws
            .filter_lines("app.log", &info.stamp, &errors, None, 2)
            .unwrap();
        assert_eq!((found.total, found.lines), (102, 1003));
        // Only what was added was read, and the checks of the file.
        assert!(ws.bytes_read_for_tests() - read < 20_000);
        let rows = ws
            .filter_rows("app.log", &info.stamp, &errors, 100, 10, None)
            .unwrap();
        let lines: Vec<u64> = rows.iter().map(|row| row.line).collect();
        assert_eq!(lines, [1001, 1003]);
        assert_eq!(rows[1].text, "an error with no line feed");
    }

    #[test]
    fn two_growing_logs_on_screen_are_not_read_again_from_their_start() {
        let dir = tempfile::tempdir().unwrap();
        let names = ["a.log", "b.log"];
        for name in names {
            fs::write(dir.path().join(name), log_of(5000)).unwrap();
        }
        let ws = Workspace::open(dir.path()).unwrap();
        ws.pin_lines(&names).unwrap();
        let errors = spec("error");
        let mut ticket = 0;
        let mut total_of = |name: &str| {
            ticket += 1;
            let info = ws.open_lines(name).unwrap();
            ws.filter_lines(name, &info.stamp, &errors, None, ticket)
                .unwrap()
                .total
        };
        assert_eq!(names.map(&mut total_of), [500, 500]);

        // The two logs grow in turn, as they do while both are written to.
        let read = ws.bytes_read_for_tests();
        for _ in 0..10 {
            for name in names {
                let path = dir.path().join(name);
                let mut file =
                    fs::OpenOptions::new().append(true).open(path).unwrap();
                file.write_all(b"one more ERROR\n").unwrap();
                total_of(name);
            }
        }
        assert_eq!(names.map(&mut total_of), [510, 510]);
        // One log alone has about 200,000 bytes.
        let read = ws.bytes_read_for_tests() - read;
        assert!(read < 400_000, "{read} bytes were read");
    }

    #[test]
    fn a_filter_can_be_a_pattern_and_can_show_the_other_lines() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("app.log"), log_of(100)).unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        let info = ws.open_lines("app.log").unwrap();
        let mut pattern = spec(r"item \d5 ");
        pattern.regex = true;
        let found = ws
            .filter_lines("app.log", &info.stamp, &pattern, None, 1)
            .unwrap();
        assert_eq!(found.total, 9);
        let mut others = spec("INFO");
        others.invert = true;
        others.match_case = true;
        let found = ws
            .filter_lines("app.log", &info.stamp, &others, None, 2)
            .unwrap();
        assert_eq!(found.total, 20);
        let rows = ws
            .filter_rows("app.log", &info.stamp, &others, 0, 1, None)
            .unwrap();
        assert_eq!((rows[0].line, rows[0].spans.len()), (5, 0));
        let mut bad = spec("(");
        bad.regex = true;
        let error = ws
            .filter_lines("app.log", &info.stamp, &bad, None, 3)
            .unwrap_err();
        assert_eq!(error.code, "bad_filter");
        // A filter that an earlier call started is stopped by a later one.
        let late =
            ws.filter_lines("app.log", &info.stamp, &spec("WARN"), None, 1);
        assert!(!late.unwrap().done);
    }

    #[test]
    fn an_agent_gets_an_overview_a_part_and_the_matches_of_a_log() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("app.log"), log_of(1000)).unwrap();
        fs::write(dir.path().join("tiny.log"), "one\ntwo\n").unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        let overview = ws.log_overview("app.log").unwrap();
        assert_eq!((overview.lines, overview.first.len()), (1000, 5));
        assert_eq!(overview.last[4], "2026-12-05 10:00:00 ERROR item 1000 é");
        let text = overview.text("app.log");
        assert!(text.starts_with("app.log has 1000 lines and "));
        assert!(text.contains("\n996\t2026-12-05 10:00:00 INFO item 996 é\n"));
        let tiny = ws.log_overview("tiny.log").unwrap();
        assert_eq!((tiny.first.len(), tiny.last.len()), (2, 0));

        let part = ws.log_lines("app.log", 999, 10).unwrap();
        assert_eq!(part.len(), 2);
        assert_eq!(part[0].0, 999);

        let found = ws.log_search("app.log", "ERROR|WARN", 500, 3, 4).unwrap();
        assert_eq!((found.total, found.lines), (200, 1000));
        let lines: Vec<u64> = found.rows.iter().map(|row| row.0).collect();
        assert_eq!(lines, [500, 505, 510]);
        assert_eq!(found.next, Some(515));
        let counts: Vec<(u64, u64)> =
            found.parts.iter().map(|part| (part.0, part.2)).collect();
        assert_eq!(counts, [(1, 50), (251, 50), (501, 50), (751, 50)]);
        assert!(ws.log_search("app.log", "(", 1, 3, 4).is_err());
        let long = "x".repeat(1000);
        assert_eq!(for_agent(&long).chars().count(), AGENT_LINE_CHARS + 1);
    }

    #[test]
    fn many_lines_are_marked_as_each_line_alone_would_be() {
        let text = "one\r\n\ntwo a\nb two\n  \nthree\nlast a\n";
        let alone = |pattern: &Regex, invert: bool| {
            let mut set = LineSet::default();
            for line in lines_of(text.as_bytes()) {
                set.push(pattern.is_match(line) != invert);
            }
            (0..set.len())
                .map(|at| set.contains(at))
                .collect::<Vec<_>>()
        };
        // The patterns have anchors, an empty match, and white space that
        // could reach from the end of one line into the next.
        for query in
            ["two", "^t", "o$", "^$", "a\\s+b", "\\s+", "x*", "three|a$"]
        {
            for invert in [false, true] {
                let mut spec = spec(query);
                spec.regex = true;
                let pattern = spec.pattern().unwrap();
                let mut set = LineSet::default();
                mark_lines(&pattern, text.as_bytes(), invert, &mut set);
                let together: Vec<bool> =
                    (0..set.len()).map(|at| set.contains(at)).collect();
                assert_eq!(together, alone(&pattern, invert), "{query}");
            }
        }
    }

    #[test]
    fn the_marks_say_where_the_errors_and_the_warnings_are() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app.log");
        let mut text = String::new();
        for at in 0..4000 {
            text.push_str(match at {
                10 => "2026-12-05 10:00:00 ERROR failed\n\tat run\n",
                2000 => "2026-12-05 10:00:00 WARN slow\n",
                _ => "2026-12-05 10:00:00 INFO fine\n",
            });
        }
        fs::write(&path, &text).unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        let info = ws.open_lines("app.log").unwrap();
        let syntax = Syntax::parse(
            "start = '^\\d{4}-'\n\
             [[rule]]\nname = \"e\"\nmatch = 'ERROR'\nstyle = \"error\"\n\
             [[rule]]\nname = \"w\"\nmatch = 'WARN'\nstyle = \"warn\"\n\
             [[rule]]\nname = \"i\"\nmatch = 'INFO'\nstyle = \"green\"\n",
        )
        .unwrap();
        let marks = ws.log_marks("app.log", &info.stamp, &syntax, 1).unwrap();
        // The line that goes on with the error counts as one.
        assert_eq!((marks.errors, marks.warnings), (2, 1));
        assert_eq!(marks.parts, [(2, MarkKind::Error), (500, MarkKind::Warn)]);
        assert_eq!(marks.rules, [2, 1, 3998]);
        assert_eq!(
            (marks.last_error, marks.last_warning),
            (Some(12), Some(2002))
        );
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(b"2026-12-05 10:00:00 ERROR again\n")
            .unwrap();
        drop(file);
        ws.open_lines("app.log").unwrap();
        let read = ws.bytes_read_for_tests();
        let marks = ws.log_marks("app.log", &info.stamp, &syntax, 2).unwrap();
        assert_eq!(marks.errors, 3);
        assert_eq!(marks.parts.last(), Some(&(999, MarkKind::Error)));
        assert_eq!(marks.last_error, Some(4002));
        assert!(ws.bytes_read_for_tests() - read < 20_000);

        // A filter with levels shows the lines of those kinds, and the
        // lines that go on with them.
        let only = |levels: &[MarkKind], query: &str| FilterSpec {
            levels: levels.to_vec(),
            ..spec(query)
        };
        let errors = only(&[MarkKind::Error], "");
        let found = ws
            .filter_lines("app.log", &info.stamp, &errors, Some(&syntax), 3)
            .unwrap();
        assert_eq!((found.total, found.done), (3, true));
        let rows = ws
            .filter_rows("app.log", &info.stamp, &errors, 0, 10, None)
            .unwrap();
        let lines: Vec<u64> = rows.iter().map(|row| row.line).collect();
        assert_eq!(lines, [11, 12, 4002]);
        assert!(rows.iter().all(|row| row.spans.is_empty()));
        let both = only(&[MarkKind::Error, MarkKind::Warn], "");
        let found = ws
            .filter_lines("app.log", &info.stamp, &both, Some(&syntax), 4)
            .unwrap();
        assert_eq!(found.total, 4);
        // The text of the filter is looked for in the lines of those
        // kinds only.
        let again = only(&[MarkKind::Error], "again");
        let found = ws
            .filter_lines("app.log", &info.stamp, &again, Some(&syntax), 5)
            .unwrap();
        assert_eq!(found.total, 1);
        let fine = only(&[MarkKind::Error], "fine");
        let found = ws
            .filter_lines("app.log", &info.stamp, &fine, Some(&syntax), 6)
            .unwrap();
        assert_eq!(found.total, 0);
        // Without a syntax, nothing says which lines are errors.
        let refused = ws
            .filter_lines("app.log", &info.stamp, &errors, None, 7)
            .unwrap_err();
        assert_eq!(refused.code, "bad_filter");
    }
}
