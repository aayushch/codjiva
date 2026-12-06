//! Watches: patterns the user asks the app to look for in log files.
//!
//! A watch belongs to one file of the workspace. It has a pattern, in the
//! notation of the filter of the log view. For each watch the app counts
//! the lines of the file that hold a match, keeps the last of them, and
//! counts apart the matching lines that were written after the user last
//! looked at the watch (`WatchState::fresh`). The interface shows a watch
//! with such lines as one that needs attention.
//!
//! A watch works for a file that is not on screen. One thread looks at
//! every watched file of the workspace ([`Watches::start`]).
//!
//! What costs time and memory.
//!   - Once every [`TICK`] the thread asks the file system for the size
//!     of each watched file and the time of its last change. A file that
//!     has neither grown nor changed is not opened.
//!   - Of a file that has grown, only the bytes that were added are read,
//!     once for all watches of the file.
//!   - A watch that is new reads its file from the start, once, to count
//!     the lines the file already has.
//!   - At most [`ROUND_BYTES`] of one file are read before the other
//!     files have their turn, so one large file does not keep the
//!     watches of the others waiting. While a file has more to read, the
//!     thread goes on without waiting for the next tick.
//!   - Nothing is kept for a line but the count. The memory a watch uses
//!     does not grow with its file.
//!   - The interface is told what changed at most once every
//!     [`REPORT_EVERY`], with all files in one report.
//!
//! A file that is replaced. A log is often moved away and started anew.
//! The app notices that when the file is shorter than what was read of
//! it, or when its first [`HEAD_BYTES`] bytes are other ones. The watches
//! of the file then start at the start of the new file with a count of 0.
//!
//! What is saved. The watches of every file are saved in
//! `.codjiva/watches.json` when the user changes them. How far each watch
//! has read and what it counted is saved in
//! `.codjiva/cache/watch-progress.json`, at most once every
//! [`SAVE_EVERY`] and when the workspace is closed. A workspace that is
//! opened again goes on where it stopped: it reads what was added to the
//! files meanwhile, and nothing else.

use std::collections::BTreeMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

use regex::bytes::Regex;
use serde::{Deserialize, Serialize};

use crate::error::{AppError, Result};
use crate::logs::FilterSpec;
use crate::names::DOT_DIR;
use crate::util;
use crate::workspace::Workspace;

/// How long the thread waits between two looks at the watched files.
pub const TICK: Duration = Duration::from_secs(1);
/// How often at most the interface is told what changed.
pub const REPORT_EVERY: Duration = Duration::from_millis(250);
/// How often at most the progress of the watches is saved.
pub const SAVE_EVERY: Duration = Duration::from_secs(5);
/// How many bytes of one file are read at most before the other files
/// have their turn.
pub const ROUND_BYTES: u64 = 64 * 1024 * 1024;
/// How many bytes of a file are read at once.
const CHUNK_BYTES: u64 = 1024 * 1024;
/// How many bytes of the start of a file are compared to notice that the
/// file was replaced.
const HEAD_BYTES: u64 = 256;
/// The most characters of a matching line that are kept to show it.
const TEXT_CHARS: usize = 300;
/// `Watch::since` of a watch for which no line that is in its file now
/// counts as new. The first look at the file puts the size of the file in
/// its place.
const NO_LINE_IS_NEW: u64 = u64::MAX;

/// A watch as the user wrote it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchSpec {
    /// A name the interface chose for this watch. No two watches of one
    /// file have the same.
    pub id: String,
    /// What the user calls the watch.
    pub name: String,
    /// What is looked for: a text, or a pattern in the notation of the
    /// `regex` crate when `regex` is true.
    pub query: String,
    #[serde(default)]
    pub regex: bool,
    /// Capital and small letters count as the same unless this is true.
    #[serde(default)]
    pub match_case: bool,
}

impl WatchSpec {
    /// True when `other` looks for the same thing in the same way. The
    /// name does not count.
    fn same_pattern(&self, other: &WatchSpec) -> bool {
        self.query == other.query
            && self.regex == other.regex
            && self.match_case == other.match_case
    }

    /// The pattern that finds what the watch looks for, or the reason why
    /// there is none.
    fn pattern(&self) -> std::result::Result<Regex, String> {
        if self.query.is_empty() {
            return Err("This watch has no text to look for.".to_string());
        }
        FilterSpec {
            query: self.query.clone(),
            regex: self.regex,
            match_case: self.match_case,
            invert: false,
            levels: Vec::new(),
        }
        .pattern()
        .map_err(|error| match error.detail {
            Some(detail) => format!("{} {detail}", error.message),
            None => error.message,
        })
    }
}

/// What a watch found so far.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchState {
    #[serde(flatten)]
    pub spec: WatchSpec,
    /// How many lines of the file hold a match, of the lines that were
    /// read.
    pub total: u64,
    /// How many of those lines were written after the user last looked
    /// at the watch, or after the watch was made.
    pub fresh: u64,
    /// The last line that holds a match: its number in the file, counted
    /// from 1, and its text, of which at most the first 300 characters
    /// are kept.
    pub last_line: Option<u64>,
    pub last_text: Option<String>,
    /// True while a part of the file is not read yet.
    pub reading: bool,
    /// Why the pattern of the watch cannot be used, if it cannot.
    pub problem: Option<String>,
}

/// The watches of one file.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileWatches {
    /// The path of the file inside the workspace.
    pub rel_path: String,
    pub watches: Vec<WatchState>,
}

/// One watch with how far it has read.
#[derive(Debug, Clone)]
struct Watch {
    spec: WatchSpec,
    pattern: std::result::Result<Regex, String>,
    /// The byte of the file after the last line that was read, and how
    /// many lines are in front of that byte.
    read_to: u64,
    lines: u64,
    total: u64,
    fresh: u64,
    /// A matching line that starts at this byte of the file or after it
    /// counts for `fresh`.
    since: u64,
    last_line: Option<u64>,
    last_text: Option<String>,
}

impl Watch {
    /// A watch that has read nothing. The lines the file has in front of
    /// byte `since` do not count as new.
    fn new(spec: WatchSpec, since: u64) -> Watch {
        Watch {
            pattern: spec.pattern(),
            spec,
            read_to: 0,
            lines: 0,
            total: 0,
            fresh: 0,
            since,
            last_line: None,
            last_text: None,
        }
    }

    /// Starts at the start of a file that replaced the one that was read.
    /// Every line of the new file counts as new. `fresh` is kept, because
    /// the user has not looked at those lines.
    fn restart(&mut self) {
        self.read_to = 0;
        self.lines = 0;
        self.total = 0;
        self.since = 0;
        self.last_line = None;
        self.last_text = None;
    }
}

/// The size of a file and the time of its last change in nanoseconds
/// since 1970.
type Facts = (u64, u128);

/// One watched file.
#[derive(Debug, Clone, Default)]
struct Watched {
    /// The full path of the file, or `None` while the file is not there
    /// or is outside of the workspace.
    path: Option<PathBuf>,
    watches: Vec<Watch>,
    /// How many bytes of the start of the file were hashed, and their
    /// hash. With them a file that was replaced is told from one that
    /// was added to.
    head: (u64, u64),
    /// What the file system said of the file at the last look.
    facts: Option<Facts>,
}

impl Watched {
    fn state(&self, rel: &str) -> FileWatches {
        let size = self.facts.map_or(0, |facts| facts.0);
        FileWatches {
            rel_path: rel.to_string(),
            watches: self
                .watches
                .iter()
                .map(|watch| WatchState {
                    spec: watch.spec.clone(),
                    total: watch.total,
                    fresh: watch.fresh,
                    last_line: watch.last_line,
                    last_text: watch.last_text.clone(),
                    reading: watch.pattern.is_ok() && watch.read_to < size,
                    problem: watch.pattern.clone().err(),
                })
                .collect(),
        }
    }
}

/// `.codjiva/watches.json` as it is written.
#[derive(Debug, Default, Serialize, Deserialize)]
struct SavedSpecs {
    files: BTreeMap<String, Vec<WatchSpec>>,
}

/// What `.codjiva/cache/watch-progress.json` holds for one watch.
#[derive(Debug, Serialize, Deserialize)]
struct SavedWatch {
    /// The watch this progress is of. It is used only for a watch that
    /// still looks for the same thing.
    spec: WatchSpec,
    read_to: u64,
    lines: u64,
    total: u64,
    fresh: u64,
    since: u64,
    last_line: Option<u64>,
    last_text: Option<String>,
}

/// What `.codjiva/cache/watch-progress.json` holds for one file.
#[derive(Debug, Default, Serialize, Deserialize)]
struct SavedFile {
    head: (u64, u64),
    watches: Vec<SavedWatch>,
}

type OnChange = Box<dyn Fn(Vec<FileWatches>) + Send + Sync>;

struct Inner {
    /// The folder of the workspace, with every symbolic link in its path
    /// followed.
    root: PathBuf,
    specs_file: PathBuf,
    progress_file: PathBuf,
    /// The watched files, by their path inside the workspace.
    files: Mutex<BTreeMap<String, Watched>>,
    /// True when the workspace was closed and the thread has to end.
    stop: AtomicBool,
    /// True when the thread was started.
    started: AtomicBool,
    /// The thread waits on this between two looks. It is woken when a
    /// watch was changed and when the workspace is closed.
    woken: (Mutex<bool>, Condvar),
    /// True when something changed that is not in the progress file yet.
    unsaved: AtomicBool,
}

/// The watches of a workspace. Dropping this value ends the thread and
/// saves the progress.
pub struct Watches {
    inner: Arc<Inner>,
}

/// The hash of `bytes` (FNV-1a, 64 bits).
fn hash_of(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(*byte)).wrapping_mul(0x0000_0100_0000_01b3)
    })
}

fn facts_of(path: &Path) -> Option<Facts> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |since| since.as_nanos());
    Some((meta.len(), modified))
}

/// The full path of the file at `rel` inside `root`, or `None` when the
/// file is not there, or when `rel` leads outside of `root`, also through
/// a symbolic link.
fn locate(root: &Path, rel: &str) -> Option<PathBuf> {
    let inside = Path::new(rel)
        .components()
        .all(|part| matches!(part, Component::Normal(_) | Component::CurDir));
    if !inside {
        return None;
    }
    let real = std::fs::canonicalize(root.join(rel)).ok()?;
    real.starts_with(root).then_some(real)
}

/// What one watch has to read of a file, and what it found there.
struct Cursor {
    spec: WatchSpec,
    pattern: Regex,
    /// `Watch::read_to` when the reading was planned. What was found is
    /// used only for a watch that is still there.
    planned: u64,
    read_to: u64,
    lines: u64,
    since: u64,
    /// How many lines with a match were found, and how many of them
    /// count as new.
    found: u64,
    fresh: u64,
    last: Option<(u64, String)>,
}

impl Cursor {
    /// Looks for the pattern in `bytes`, which are whole lines of the
    /// file that start at byte `at` of it.
    fn read(&mut self, at: u64, bytes: &[u8]) {
        // The watch has read some of these lines already.
        let skip = (self.read_to.saturating_sub(at) as usize).min(bytes.len());
        let (offset, bytes) = (at + skip as u64, &bytes[skip..]);
        let mut from = 0;
        let mut last = None;
        while from < bytes.len() {
            let Some(found) = self.pattern.find_at(bytes, from) else {
                break;
            };
            if found.start() == found.end() {
                from = found.end() + 1;
                continue;
            }
            let start = memchr::memrchr(b'\n', &bytes[..found.start()])
                .map_or(0, |feed| feed + 1);
            let end = memchr::memchr(b'\n', &bytes[found.start()..])
                .map_or(bytes.len(), |feed| found.start() + feed);
            self.found += 1;
            if offset + start as u64 >= self.since {
                self.fresh += 1;
            }
            last = Some((start, end));
            from = end + 1;
        }
        if let Some((start, end)) = last {
            let line = self.lines
                + memchr::memchr_iter(b'\n', &bytes[..start]).count() as u64
                + 1;
            let text = String::from_utf8_lossy(&bytes[start..end]);
            let text = text.trim_end_matches('\r');
            self.last = Some((line, text.chars().take(TEXT_CHARS).collect()));
        }
        self.lines += memchr::memchr_iter(b'\n', bytes).count() as u64;
        self.read_to = offset + bytes.len() as u64;
    }
}

/// What a look at one file found.
struct Looked {
    facts: Option<Facts>,
    head: (u64, u64),
    /// True when the file is another one than the one that was read.
    replaced: bool,
    cursors: Vec<Cursor>,
    /// True when the file has more whole lines that were not read,
    /// because `budget` bytes were read.
    more: bool,
}

/// Reads up to `len` bytes of `file` from byte `at`.
fn read_at(file: &mut File, at: u64, len: u64) -> std::io::Result<Vec<u8>> {
    file.seek(SeekFrom::Start(at))?;
    let mut bytes = Vec::with_capacity(len as usize);
    file.take(len).read_to_end(&mut bytes)?;
    Ok(bytes)
}

/// Looks at the file at `path` for the watches in `cursors`, and reads at
/// most `budget` bytes of it.
fn look(
    path: &Path,
    known: (Option<Facts>, (u64, u64)),
    mut cursors: Vec<Cursor>,
    budget: u64,
) -> std::io::Result<Looked> {
    let (before, mut head) = known;
    let Some(facts) = facts_of(path) else {
        return Ok(Looked {
            facts: None,
            head,
            replaced: false,
            cursors,
            more: false,
        });
    };
    let size = facts.0;
    let behind = cursors.iter().any(|cursor| cursor.read_to < size);
    if before == Some(facts) && !behind {
        return Ok(Looked {
            facts: Some(facts),
            head,
            replaced: false,
            cursors,
            more: false,
        });
    }
    let mut file = File::open(path)?;
    // The file was replaced when it is shorter than what was read of it,
    // or when it starts with other bytes than before.
    let start = read_at(&mut file, 0, HEAD_BYTES)?;
    let shorter = cursors.iter().any(|cursor| cursor.read_to > size);
    // When no bytes of the start were hashed before, there is nothing to
    // compare with. That is so for a file that was not looked at yet, and
    // for a file that was empty.
    let other_start = head.0 > 0
        && ((start.len() as u64) < head.0
            || hash_of(&start[..head.0 as usize]) != head.1);
    let replaced = shorter || other_start;
    for cursor in &mut cursors {
        if replaced {
            cursor.read_to = 0;
            cursor.lines = 0;
            cursor.since = 0;
        } else if cursor.since == NO_LINE_IS_NEW {
            cursor.since = size;
        }
    }
    head = (start.len() as u64, hash_of(&start));

    let mut at = cursors
        .iter()
        .map(|cursor| cursor.read_to)
        .min()
        .unwrap_or(0);
    let end = size.min(at.saturating_add(budget));
    let mut more = false;
    while at < size {
        if at >= end {
            more = true;
            break;
        }
        // The lines of the file from `at`: as many as are whole in the
        // next `CHUNK_BYTES` bytes, or in what is left of `budget` when
        // that is less. A line that is longer than those bytes is read
        // with twice as many, up to `ROUND_BYTES`. A line that is longer
        // still is looked at in pieces.
        let mut want = CHUNK_BYTES.min(end - at);
        let (bytes, whole) = loop {
            let bytes = read_at(&mut file, at, want)?;
            let feed = memchr::memrchr(b'\n', &bytes);
            let rest = at + (bytes.len() as u64) < size;
            match feed {
                Some(feed) => break (bytes, feed + 1),
                None if rest && want < ROUND_BYTES => want *= 2,
                None if rest => {
                    let all = bytes.len();
                    break (bytes, all);
                }
                // The last line of the file has no line feed yet.
                None => break (bytes, 0),
            }
        };
        if whole == 0 {
            break;
        }
        for cursor in &mut cursors {
            cursor.read(at, &bytes[..whole]);
        }
        at += whole as u64;
    }
    Ok(Looked {
        facts: Some(facts),
        head,
        replaced,
        cursors,
        more,
    })
}

impl Inner {
    /// Looks at every watched file once, and reads at most `budget`
    /// bytes of each. The answer is the paths of the files whose watches
    /// changed, and whether a file has more to read.
    fn round(&self, budget: u64) -> (Vec<String>, bool) {
        let names: Vec<String> = self.lock().keys().cloned().collect();
        let mut changed = Vec::new();
        let mut more = false;
        for rel in names {
            // What has to be read is written down with the lock, and the
            // file is read without it, so that the interface never waits
            // for the reading of a file.
            let planned = {
                let mut files = self.lock();
                let Some(file) = files.get_mut(&rel) else {
                    continue;
                };
                if file.path.is_none() {
                    file.path = locate(&self.root, &rel);
                }
                let cursors: Vec<Cursor> = file
                    .watches
                    .iter()
                    .filter_map(|watch| {
                        Some(Cursor {
                            spec: watch.spec.clone(),
                            pattern: watch.pattern.clone().ok()?,
                            planned: watch.read_to,
                            read_to: watch.read_to,
                            lines: watch.lines,
                            since: watch.since,
                            found: 0,
                            fresh: 0,
                            last: None,
                        })
                    })
                    .collect();
                file.path
                    .clone()
                    .map(|path| (path, (file.facts, file.head), cursors))
            };
            let Some((path, known, cursors)) = planned else {
                continue;
            };
            let Ok(looked) = look(&path, known, cursors, budget) else {
                continue;
            };
            let mut files = self.lock();
            let Some(file) = files.get_mut(&rel) else {
                continue;
            };
            let before = file.state(&rel);
            file.facts = looked.facts;
            file.head = looked.head;
            if looked.facts.is_none() {
                // The file is gone. It is looked for again at its path.
                file.path = None;
            }
            for cursor in looked.cursors {
                let Some(watch) = file.watches.iter_mut().find(|watch| {
                    watch.spec.id == cursor.spec.id
                        && watch.spec.same_pattern(&cursor.spec)
                        && watch.read_to == cursor.planned
                }) else {
                    continue;
                };
                if looked.replaced {
                    watch.restart();
                }
                watch.read_to = cursor.read_to;
                watch.lines = cursor.lines;
                watch.since = cursor.since;
                watch.total += cursor.found;
                watch.fresh += cursor.fresh;
                if let Some((line, text)) = cursor.last {
                    watch.last_line = Some(line);
                    watch.last_text = Some(text);
                }
            }
            if file.state(&rel) != before {
                changed.push(rel);
                self.unsaved.store(true, Ordering::SeqCst);
            }
            more |= looked.more;
        }
        (changed, more)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, BTreeMap<String, Watched>> {
        self.files.lock().expect("the lock is whole")
    }

    fn states(&self, of: &[String]) -> Vec<FileWatches> {
        let files = self.lock();
        of.iter()
            .filter_map(|rel| files.get(rel).map(|file| file.state(rel)))
            .collect()
    }

    /// Writes how far every watch has read, when something changed since
    /// it was written last. A file that cannot be written is tried again
    /// at the next call.
    fn save_progress(&self) {
        if !self.unsaved.swap(false, Ordering::SeqCst) {
            return;
        }
        let saved: BTreeMap<String, SavedFile> = self
            .lock()
            .iter()
            .map(|(rel, file)| {
                let watches = file
                    .watches
                    .iter()
                    .map(|watch| SavedWatch {
                        spec: watch.spec.clone(),
                        read_to: watch.read_to,
                        lines: watch.lines,
                        total: watch.total,
                        fresh: watch.fresh,
                        since: watch.since,
                        last_line: watch.last_line,
                        last_text: watch.last_text.clone(),
                    })
                    .collect();
                let file = SavedFile {
                    head: file.head,
                    watches,
                };
                (rel.clone(), file)
            })
            .collect();
        let written = serde_json::to_string(&saved)
            .map_err(|error| AppError::new("save_failed", error.to_string()))
            .and_then(|text| util::write_atomic(&self.progress_file, &text));
        if written.is_err() {
            self.unsaved.store(true, Ordering::SeqCst);
        }
    }

    /// Writes the watches of every file as the user made them.
    fn save_specs(&self) -> Result<()> {
        let saved = SavedSpecs {
            files: self
                .lock()
                .iter()
                .map(|(rel, file)| {
                    let specs = file.watches.iter().map(|one| one.spec.clone());
                    (rel.clone(), specs.collect())
                })
                .collect(),
        };
        let text = serde_json::to_string_pretty(&saved)
            .map_err(|error| AppError::new("save_failed", error.to_string()))?;
        util::write_atomic(&self.specs_file, &text)
    }

    fn wake(&self) {
        *self.woken.0.lock().expect("the lock is whole") = true;
        self.woken.1.notify_all();
    }
}

impl Watches {
    /// The watches that are saved for the workspace at `root`, each with
    /// what it had read and counted when it was saved. Nothing is read of
    /// the watched files here.
    pub fn load(root: &Path) -> Watches {
        let dot = root.join(DOT_DIR);
        let specs_file = dot.join("watches.json");
        let progress_file = dot.join("cache").join("watch-progress.json");
        let read = |path: &Path| std::fs::read_to_string(path).ok();
        let specs: SavedSpecs = read(&specs_file)
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();
        let mut progress: BTreeMap<String, SavedFile> = read(&progress_file)
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();
        let root = std::fs::canonicalize(root).unwrap_or(root.to_path_buf());
        let mut files = BTreeMap::new();
        for (rel, specs) in specs.files {
            let saved = progress.remove(&rel).unwrap_or_default();
            let watches = specs
                .into_iter()
                .map(|spec| {
                    let kept = saved.watches.iter().find(|one| {
                        one.spec.id == spec.id && one.spec.same_pattern(&spec)
                    });
                    match kept {
                        // A watch without saved progress reads its file
                        // from the start, and counts no line as new.
                        None => Watch::new(spec, NO_LINE_IS_NEW),
                        Some(kept) => Watch {
                            read_to: kept.read_to,
                            lines: kept.lines,
                            total: kept.total,
                            fresh: kept.fresh,
                            since: kept.since,
                            last_line: kept.last_line,
                            last_text: kept.last_text.clone(),
                            ..Watch::new(spec, 0)
                        },
                    }
                })
                .collect();
            let file = Watched {
                path: None,
                watches,
                head: saved.head,
                facts: None,
            };
            files.insert(rel, file);
        }
        Watches {
            inner: Arc::new(Inner {
                root,
                specs_file,
                progress_file,
                files: Mutex::new(files),
                stop: AtomicBool::new(false),
                started: AtomicBool::new(false),
                woken: (Mutex::new(false), Condvar::new()),
                unsaved: AtomicBool::new(false),
            }),
        }
    }

    /// Starts the thread that looks at the watched files. `on_change` is
    /// called from that thread with the watches of every file whose
    /// watches changed, at most once every [`REPORT_EVERY`]. A second
    /// call does nothing.
    pub fn start(
        &self,
        on_change: impl Fn(Vec<FileWatches>) + Send + Sync + 'static,
    ) {
        if self.inner.started.swap(true, Ordering::SeqCst) {
            return;
        }
        let inner = self.inner.clone();
        let on_change: OnChange = Box::new(on_change);
        std::thread::spawn(move || {
            let mut pending: Vec<String> = Vec::new();
            let mut reported = Instant::now();
            let mut saved = Instant::now();
            while !inner.stop.load(Ordering::SeqCst) {
                let (changed, more) = inner.round(ROUND_BYTES);
                for rel in changed {
                    if !pending.contains(&rel) {
                        pending.push(rel);
                    }
                }
                let due = reported.elapsed() >= REPORT_EVERY || !more;
                if due && !pending.is_empty() {
                    on_change(inner.states(&pending));
                    pending.clear();
                    reported = Instant::now();
                }
                if saved.elapsed() >= SAVE_EVERY {
                    inner.save_progress();
                    saved = Instant::now();
                }
                if more {
                    continue;
                }
                let (lock, condvar) = &inner.woken;
                let mut woken = lock.lock().expect("the lock is whole");
                if !*woken {
                    woken = condvar
                        .wait_timeout(woken, TICK)
                        .expect("the lock is whole")
                        .0;
                }
                *woken = false;
            }
        });
    }

    /// The watches of every watched file.
    pub fn list(&self) -> Vec<FileWatches> {
        let files = self.inner.lock();
        files.iter().map(|(rel, file)| file.state(rel)).collect()
    }

    /// Looks at every watched file once, as the thread does, and reads at
    /// most `budget` bytes of each. The answer is the paths of the files
    /// whose watches changed, and whether a file has more to read.
    #[cfg(test)]
    pub(crate) fn round(&self, budget: u64) -> (Vec<String>, bool) {
        self.inner.round(budget)
    }

    #[cfg(test)]
    pub(crate) fn save(&self) {
        self.inner.save_progress();
    }
}

impl Drop for Watches {
    fn drop(&mut self) {
        self.inner.stop.store(true, Ordering::SeqCst);
        self.inner.wake();
        self.inner.save_progress();
    }
}

impl Workspace {
    /// Starts to look at the watched files of this workspace (see
    /// [`Watches::start`]).
    pub fn watches_start(
        &self,
        on_change: impl Fn(Vec<FileWatches>) + Send + Sync + 'static,
    ) {
        self.watches.start(on_change);
    }

    /// The watches of every watched file of this workspace.
    pub fn watches_list(&self) -> Vec<FileWatches> {
        self.watches.list()
    }

    /// Makes `specs` the watches of the file at `rel`, and saves them.
    ///   - A watch that the file already has under the same id, and that
    ///     looks for the same thing, keeps what it counted.
    ///   - Any other watch starts anew. It reads the file from its start
    ///     and counts every line with a match. Only lines that are
    ///     written from now on count as new.
    ///   - With no watch in `specs`, the file is not watched any more.
    pub fn watches_set(
        &self,
        rel: &str,
        specs: Vec<WatchSpec>,
    ) -> Result<FileWatches> {
        let path = self.resolve(rel)?;
        let inner = &self.watches.inner;
        let size = facts_of(&path).map_or(0, |facts| facts.0);
        let state = {
            let mut files = inner.lock();
            let mut file = files.remove(rel).unwrap_or_default();
            file.path = locate(&inner.root, rel);
            file.watches = specs
                .into_iter()
                .map(|spec| {
                    let kept = file.watches.iter().find(|one| {
                        one.spec.id == spec.id && one.spec.same_pattern(&spec)
                    });
                    match kept {
                        Some(kept) => Watch {
                            spec,
                            ..kept.clone()
                        },
                        None => Watch::new(spec, size),
                    }
                })
                .collect();
            let state = file.state(rel);
            if !file.watches.is_empty() {
                files.insert(rel.to_string(), file);
            }
            state
        };
        crate::store::ensure(self)?;
        inner.save_specs()?;
        inner.unsaved.store(true, Ordering::SeqCst);
        inner.wake();
        Ok(state)
    }

    /// Says that the user has looked at the watch `id` of the file at
    /// `rel`: no line it found so far counts as new any more.
    pub fn watch_seen(&self, rel: &str, id: &str) -> Option<FileWatches> {
        let inner = &self.watches.inner;
        let mut files = inner.lock();
        let file = files.get_mut(rel)?;
        let watch = file.watches.iter_mut().find(|one| one.spec.id == id)?;
        watch.fresh = 0;
        watch.since = watch.read_to;
        inner.unsaved.store(true, Ordering::SeqCst);
        Some(file.state(rel))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Write;

    fn spec(id: &str, query: &str) -> WatchSpec {
        WatchSpec {
            id: id.to_string(),
            name: query.to_string(),
            query: query.to_string(),
            regex: false,
            match_case: false,
        }
    }

    fn add(path: &Path, text: &str) {
        let mut file = fs::OpenOptions::new().append(true).open(path).unwrap();
        file.write_all(text.as_bytes()).unwrap();
    }

    fn only(ws: &Workspace) -> Vec<WatchState> {
        let mut all = ws.watches_list();
        assert_eq!(all.len(), 1);
        all.remove(0).watches
    }

    #[test]
    fn a_watch_counts_the_lines_of_a_file_and_the_ones_that_are_added() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app.log");
        let mut text = String::new();
        for at in 0..1000 {
            let level = if at % 100 == 7 { "ERROR" } else { "INFO" };
            text.push_str(&format!("10:00:00 {level} item {at}\n"));
        }
        fs::write(&path, &text).unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        let state = ws
            .watches_set("app.log", vec![spec("a", "error"), spec("b", "")])
            .unwrap();
        // Nothing is read when a watch is made.
        assert_eq!(
            (state.watches[0].total, state.watches[0].reading),
            (0, false)
        );
        assert!(state.watches[1].problem.is_some());

        let (changed, more) = ws.watches.round(ROUND_BYTES);
        assert_eq!((changed, more), (vec!["app.log".to_string()], false));
        let watches = only(&ws);
        // The lines the file had when the watch was made are counted,
        // and none of them is new.
        assert_eq!((watches[0].total, watches[0].fresh), (10, 0));
        assert_eq!(watches[0].last_line, Some(908));
        assert_eq!(
            watches[0].last_text.as_deref(),
            Some("10:00:00 ERROR item 907")
        );
        assert!(!watches[0].reading);
        // A file that has not changed is not looked into again.
        assert_eq!(ws.watches.round(ROUND_BYTES), (Vec::new(), false));

        // Lines are added. The last one has no line feed yet, and is
        // not counted before it has one.
        add(
            &path,
            "10:00:01 ERROR one\r\n10:00:02 INFO two\n10:00:03 ERR",
        );
        let (changed, _) = ws.watches.round(ROUND_BYTES);
        assert_eq!(changed, ["app.log"]);
        let watches = only(&ws);
        assert_eq!((watches[0].total, watches[0].fresh), (11, 1));
        assert_eq!(watches[0].last_line, Some(1001));
        assert_eq!(watches[0].last_text.as_deref(), Some("10:00:01 ERROR one"));
        add(&path, "OR three\n");
        ws.watches.round(ROUND_BYTES);
        let watches = only(&ws);
        assert_eq!((watches[0].total, watches[0].fresh), (12, 2));
        assert_eq!(watches[0].last_line, Some(1003));

        // The user looks at the watch.
        let seen = ws.watch_seen("app.log", "a").unwrap();
        assert_eq!((seen.watches[0].total, seen.watches[0].fresh), (12, 0));
        add(&path, "10:00:04 error four\n");
        ws.watches.round(ROUND_BYTES);
        assert_eq!(only(&ws)[0].fresh, 1);

        // A watch that is renamed keeps what it counted. One that looks
        // for another text starts anew, and one that is left out is gone.
        let renamed = WatchSpec {
            name: "Errors".to_string(),
            ..spec("a", "error")
        };
        let state = ws
            .watches_set("app.log", vec![renamed, spec("c", "item 5")])
            .unwrap();
        assert_eq!(state.watches.len(), 2);
        assert_eq!((state.watches[0].total, state.watches[0].fresh), (13, 1));
        assert_eq!(state.watches[1].total, 0);
        ws.watches.round(ROUND_BYTES);
        let watches = only(&ws);
        assert_eq!(
            (watches[0].total, watches[0].spec.name.as_str()),
            (13, "Errors")
        );
        // "item 5", "item 50" to "item 59" and "item 500" to "item 599".
        assert_eq!((watches[1].total, watches[1].fresh), (111, 0));
        ws.watches_set("app.log", Vec::new()).unwrap();
        assert!(ws.watches_list().is_empty());
    }

    #[test]
    fn a_large_file_is_read_in_rounds() {
        let dir = tempfile::tempdir().unwrap();
        let line = "10:00:00 INFO nothing to see here, move along\n";
        let mut text = line.repeat(5000);
        text.push_str("10:00:00 PANIC at the end\n");
        fs::write(dir.path().join("big.log"), &text).unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        ws.watches_set("big.log", vec![spec("p", "panic")]).unwrap();
        // With a budget of 60,000 bytes the file of 230,026 bytes takes
        // four rounds.
        let mut rounds = 0;
        loop {
            rounds += 1;
            let (_, more) = ws.watches.round(60_000);
            if !more {
                break;
            }
            assert!(only(&ws)[0].reading);
            assert_eq!(only(&ws)[0].total, 0);
        }
        assert_eq!(rounds, 4);
        let watches = only(&ws);
        assert_eq!((watches[0].total, watches[0].last_line), (1, Some(5001)));
        assert!(!watches[0].reading);
    }

    #[test]
    fn a_file_that_is_replaced_is_read_from_its_start() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app.log");
        fs::write(&path, "one error\ntwo\nthree error\n").unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        ws.watches_set("app.log", vec![spec("a", "error")]).unwrap();
        ws.watches.round(ROUND_BYTES);
        assert_eq!((only(&ws)[0].total, only(&ws)[0].fresh), (2, 0));

        // A shorter file in its place.
        fs::write(&path, "new error\n").unwrap();
        ws.watches.round(ROUND_BYTES);
        let watches = only(&ws);
        assert_eq!((watches[0].total, watches[0].fresh), (1, 1));
        assert_eq!(watches[0].last_line, Some(1));

        // A longer file with another start in its place.
        fs::write(&path, "other start\nan error\nmore\nan error again\n")
            .unwrap();
        ws.watches.round(ROUND_BYTES);
        let watches = only(&ws);
        assert_eq!((watches[0].total, watches[0].fresh), (2, 3));
        assert_eq!(watches[0].last_line, Some(4));

        // The file is gone, and there again.
        fs::remove_file(&path).unwrap();
        ws.watches.round(ROUND_BYTES);
        assert_eq!(only(&ws)[0].total, 2);
        fs::write(&path, "an error\n").unwrap();
        ws.watches.round(ROUND_BYTES);
        assert_eq!((only(&ws)[0].total, only(&ws)[0].fresh), (1, 4));
    }

    #[test]
    fn a_workspace_that_is_opened_again_reads_only_what_was_added() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app.log");
        fs::write(&path, "an error\nfine\n".repeat(50)).unwrap();
        {
            let ws = Workspace::open(dir.path()).unwrap();
            ws.watches_set("app.log", vec![spec("a", "error")]).unwrap();
            ws.watches.round(ROUND_BYTES);
            assert_eq!(only(&ws)[0].total, 50);
            ws.watches.save();
        }
        add(&path, "an error while the app was closed\n");
        let ws = Workspace::open(dir.path()).unwrap();
        // What was counted is there before anything is read.
        let watches = only(&ws);
        assert_eq!((watches[0].total, watches[0].fresh), (50, 0));
        ws.watches.round(ROUND_BYTES);
        let watches = only(&ws);
        assert_eq!((watches[0].total, watches[0].fresh), (51, 1));
        assert_eq!(watches[0].last_line, Some(101));

        // Without the saved progress the file is read from its start,
        // and no line counts as new.
        drop(ws);
        fs::remove_file(dir.path().join(".codjiva/cache/watch-progress.json"))
            .unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        ws.watches.round(ROUND_BYTES);
        let watches = only(&ws);
        assert_eq!((watches[0].total, watches[0].fresh), (51, 0));
    }

    #[test]
    fn the_thread_reports_what_changed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app.log");
        fs::write(&path, "fine\n").unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        let (sender, receiver) = std::sync::mpsc::channel();
        ws.watches_start(move |reports| {
            let _ = sender.send(reports);
        });
        ws.watches_set("app.log", vec![spec("a", "error")]).unwrap();
        add(&path, "an error\n");
        let wait = Duration::from_secs(10);
        let mut total = 0;
        while total == 0 {
            let reports = receiver.recv_timeout(wait).unwrap();
            assert_eq!(reports[0].rel_path, "app.log");
            total = reports[0].watches[0].total;
        }
        assert_eq!(total, 1);
    }
}
