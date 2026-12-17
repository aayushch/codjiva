//! Reads a text file that is too large to hold in memory as one text.
//!
//! The source view shows a file of up to 2 MiB as one text
//! (`Workspace::read_text`). A larger file is read with this module, in
//! chunks.
//!
//! Chunks. A chunk is a run of whole lines of the file that is at most
//! [`CHUNK_BYTES`] bytes long. Chunk 0 starts at the first byte of the
//! file, and each chunk starts where the one before it ends. A line that is
//! longer than [`CHUNK_BYTES`] by itself is a chunk of its own, and only
//! its first [`CHUNK_BYTES`] bytes are given out.
//!
//! The map. When a large file is opened, it is read once from start to end
//! to make its [`FileMap`]: for every chunk, the byte it starts at and the
//! number of its first line. With the map, reading any chunk is one seek
//! and one read, and the chunk that holds a given line is found without
//! reading the file.
//!
//! A file that changes. The map of a file is kept, and what is done with a
//! changed file depends on how it changed.
//!   - A file that was only added to at its end, as a log file is, keeps
//!     its map. Only the added bytes are read, and the chunks they make
//!     are added to the map. The chunks the map had stay where they were.
//!     Only the last of them can have become longer.
//!   - A file that changed in any other way is mapped from its start, and
//!     counts as another file from then on: its map has another
//!     [`FileMap::stamp`].
//!
//! [`FileMaps::of`] says how the two are told apart.
//!
//! What a line is. A line ends at a line feed (`\n`). A carriage return in
//! front of the line feed belongs to the line. A file that does not end
//! with a line feed has a last line without one, and an empty file has one
//! empty line. The interface splits text into lines by the same rule
//! (`linesOf` in `ui/src/lib/highlight-core.ts`), so both count alike.

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

use serde::Serialize;

use crate::error::{AppError, Result};
use crate::settings::Bookmark;

/// The most bytes a chunk holds. It is the size of the largest file the
/// source view shows as one text (`VIEW_LIMIT_BYTES` in `workspace.rs`), so
/// showing a chunk costs the interface what showing such a file costs.
pub const CHUNK_BYTES: u64 = 2 * 1024 * 1024;

/// The most places a search returns for one chunk. A chunk that holds more
/// is counted as holding this many.
pub const FIND_CHUNK_LIMIT: usize = 5000;

/// A search gives the interface at most this many marks for the right edge
/// of the view. The lines of the file are divided into this many equal
/// parts, and each part that holds a place the search found gets one mark.
const FIND_TICKS: u64 = 2000;

/// The most UTF-16 code units of a line that a bookmark keeps as its text.
/// It is `TEXT_LIMIT` of `ui/src/lib/bookmarks.ts`.
const BOOKMARK_TEXT_UNITS: usize = 300;

/// How many bytes at the start of a mapped file are remembered, and how
/// many in front of its end. When the file has grown and both are still
/// the same, the file is taken to have only been added to, as a log file
/// is (see [`FileMap::only_added_to`]).
const HEAD_BYTES: usize = 4096;
const TAIL_BYTES: u64 = 4096;

/// The number the next map that is made from the start of a file gets as
/// its `generation`.
static NEXT_GENERATION: AtomicU64 = AtomicU64::new(1);

/// The most files that have a map at one time.
const KEPT_MAPS: usize = 8;

/// How many bytes are read from a file in one step while it is mapped.
const READ_STEP_BYTES: usize = 1024 * 1024;

/// The most memory the kept results of searches take together, in bytes.
const FIND_CACHE_BYTES: usize = 16 * 1024 * 1024;

/// Where the chunks of one file start, as the file was when it was mapped.
#[derive(Debug, Clone)]
pub struct FileMap {
    /// A number that no other map made from the start of a file has. A map
    /// that was made longer because its file was added to keeps the number.
    generation: u64,
    /// The most bytes a chunk of this map holds.
    chunk_bytes: u64,
    /// The size of the file in bytes.
    len: u64,
    /// When the file was last changed, in nanoseconds since 1970.
    modified: u128,
    /// `offsets[k]` is the byte at which chunk `k` starts.
    offsets: Vec<u64>,
    /// `first_lines[k]` is the number of the first line of chunk `k`, with
    /// lines counted from 0.
    first_lines: Vec<u64>,
    /// How many line feeds the file holds.
    feeds: u64,
    /// The byte after the last line feed of the file, or 0 when the file
    /// holds no line feed.
    last_end: u64,
    /// The first bytes of the file, at most `HEAD_BYTES` of them.
    head: Vec<u8>,
    /// The last bytes of the file, at most `TAIL_BYTES` of them.
    tail: Vec<u8>,
    /// Counts the bytes that are read from files with this map and with
    /// the other maps of the same [`FileMaps`] (see
    /// [`FileMaps::bytes_read`]).
    counted: Arc<AtomicU64>,
}

/// What the interface needs to know of a large file before it reads chunks
/// of it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinesInfo {
    pub rel_path: String,
    /// The app's id for the file's language, or an empty text.
    pub highlighter: String,
    /// The size of the file in bytes.
    pub bytes: u64,
    /// How many lines the file has. It is at least 1.
    pub lines: u64,
    /// A text that stays the same while the file is only added to at its
    /// end, and is another one once the file changed in any other way (see
    /// [`FileMap::stamp`]). Every answer about the file carries it.
    ///   - With the same stamp and more `bytes`, the file has grown. The
    ///     chunks the interface holds are still right, except the last.
    ///   - With another stamp, nothing the interface holds of the file is
    ///     right any more.
    pub stamp: String,
    /// The number of the first line of every chunk, with lines counted
    /// from 0. It has one entry for each chunk of the file.
    pub chunks: Vec<u64>,
    /// True when the last line of the file ends with a line feed.
    pub final_feed: bool,
}

/// One chunk of a file, as one text.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChunk {
    /// See [`LinesInfo::stamp`].
    pub stamp: String,
    /// The number of the chunk, counted from 0.
    pub chunk: u64,
    /// The lines of the chunk with their line endings, as they are in the
    /// file. Bytes that are not valid UTF-8 are replaced. It is empty for
    /// a chunk the file does not have.
    pub text: String,
    /// The numbers, counted from 1, of the lines that are longer than a
    /// chunk. `text` holds only the start of each.
    pub cut: Vec<u64>,
    /// The byte of the file at which `text` starts. It is the start of the
    /// chunk, unless the chunk was asked for from a later byte.
    pub start: u64,
    /// The byte of the file after the last byte of the chunk.
    pub end: u64,
    /// The byte of the file at which the last line of `text` starts, when
    /// that line has no line feed yet. It is `end` when `text` ends with a
    /// line feed. When the file has grown, the interface asks for this
    /// chunk from this byte on ([`FileMap::read`]) and gets the lines that
    /// are new or longer, without the lines it has.
    pub tail: u64,
}

/// One place a search found: a line, counted from 1, and the columns of its
/// first character and of the character after its last. A column counts
/// UTF-16 code units from 0, as the interface counts them.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FoundSpan {
    pub line: u64,
    pub column: u64,
    pub end_column: u64,
}

/// A mark for the right edge of the view: the line of a place a search
/// found, and the position of that place among all the places of the file,
/// counted from 0.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FindTick {
    pub line: u64,
    pub index: u64,
}

/// What a search of a whole file found: how many places each chunk holds.
/// The places themselves are asked for one chunk at a time
/// ([`FileMap::find_in_chunk`]).
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FindSummary {
    /// See [`LinesInfo::stamp`].
    pub stamp: String,
    /// How many places the file holds, with at most [`FIND_CHUNK_LIMIT`]
    /// counted for one chunk.
    pub total: u64,
    /// True when some chunk holds more than [`FIND_CHUNK_LIMIT`] places, so
    /// the file holds more than `total`.
    pub capped: bool,
    /// True when a later search was started before this one was done. This
    /// search then stopped early and holds nothing.
    pub superseded: bool,
    /// Every chunk that holds a place, in the order of the file: the number
    /// of the chunk and how many places it holds.
    pub chunks: Vec<(u64, u64)>,
    /// The marks for the right edge of the view, in the order of the file.
    pub ticks: Vec<FindTick>,
}

/// The places a search found in one chunk.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChunkMatches {
    /// See [`LinesInfo::stamp`].
    pub stamp: String,
    /// The places, in the order of the file, at most [`FIND_CHUNK_LIMIT`].
    pub matches: Vec<FoundSpan>,
}

/// The size of a file and when it was last changed.
fn facts_of(path: &Path) -> Result<(u64, u128)> {
    let meta =
        fs::metadata(path).map_err(|e| AppError::io("read that file", e))?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |since| since.as_nanos());
    Ok((meta.len(), modified))
}

fn read_error(error: io::Error) -> AppError {
    AppError::io("read that file", error)
}

/// What a search found in the whole lines of a file up to the byte
/// `scanned_to`. A search of a file that has grown since then goes on from
/// that byte ([`FileMap::find_on`]).
#[derive(Debug, Clone, Default)]
struct FindBase {
    /// The byte the search has reached. A line starts there.
    scanned_to: u64,
    /// How many lines the file has in front of that byte.
    scanned_lines: u64,
    /// See [`FindSummary::total`].
    total: u64,
    /// See [`FindSummary::capped`].
    capped: bool,
    /// See [`FindSummary::chunks`].
    chunks: Vec<(u64, u64)>,
    /// See [`FindSummary::ticks`].
    ticks: Vec<FindTick>,
}

impl FindBase {
    /// Keeps at most one mark for each of the [`FIND_TICKS`] parts of a
    /// file of `lines` lines, and returns the part of the last mark. A
    /// file that has grown has longer parts, so two marks that were in
    /// two parts can be in one now.
    fn marks_for(&mut self, lines: u64) -> u64 {
        let mut marked = u64::MAX;
        self.ticks.retain(|tick| {
            let part = (tick.line - 1) * FIND_TICKS / lines;
            let first_of_part = part != marked;
            marked = part;
            first_of_part
        });
        marked
    }

    /// Adds the places `pattern` matches in `bytes`. `bytes` are whole
    /// lines of chunk `chunk`, the first of which has the number
    /// `first_line`, counted from 0. `lines` is how many lines the file
    /// has, and `marked` is the part of the file the last mark was made
    /// for.
    ///
    /// A chunk counts at most [`FIND_CHUNK_LIMIT`] places, with the places
    /// that were added for it before.
    fn add(
        &mut self,
        chunk: u64,
        bytes: &[u8],
        first_line: u64,
        pattern: &regex::bytes::Regex,
        lines: u64,
        marked: &mut u64,
    ) {
        let before = match self.chunks.last() {
            Some((last, places)) if *last == chunk => *places,
            _ => 0,
        };
        let room = (FIND_CHUNK_LIMIT as u64).saturating_sub(before);
        let (spans, capped) =
            spans_in(bytes, first_line, pattern, room as usize);
        self.capped |= capped;
        if spans.is_empty() {
            return;
        }
        for (at, span) in spans.iter().enumerate() {
            let part = (span.line - 1) * FIND_TICKS / lines;
            if part != *marked {
                *marked = part;
                self.ticks.push(FindTick {
                    line: span.line,
                    index: self.total + at as u64,
                });
            }
        }
        if before > 0 {
            let last = self.chunks.len() - 1;
            self.chunks[last].1 += spans.len() as u64;
        } else {
            self.chunks.push((chunk, spans.len() as u64));
        }
        self.total += spans.len() as u64;
    }
}

/// The pattern that finds `query` as plain text. Capital and small letters
/// count as the same unless `match_case` is true. `None` for a query no
/// line can hold: an empty one, and one with a line feed in it.
fn pattern_of(
    query: &str,
    match_case: bool,
) -> Result<Option<regex::bytes::Regex>> {
    if query.is_empty() || query.contains('\n') {
        return Ok(None);
    }
    regex::bytes::RegexBuilder::new(&regex::escape(query))
        .case_insensitive(!match_case)
        .build()
        .map(Some)
        .map_err(|e| AppError::new("bad_query", e.to_string()))
}

/// How many UTF-16 code units the text in `bytes` has.
fn utf16_len(bytes: &[u8]) -> u64 {
    if bytes.is_ascii() {
        return bytes.len() as u64;
    }
    String::from_utf8_lossy(bytes).encode_utf16().count() as u64
}

/// Every place `pattern` matches in `bytes`, the text of a chunk whose
/// first line has the number `first_line`, counted from 0. At most `limit`
/// places are returned. The second answer is true when the chunk holds
/// more.
fn spans_in(
    bytes: &[u8],
    first_line: u64,
    pattern: &regex::bytes::Regex,
    limit: usize,
) -> (Vec<FoundSpan>, bool) {
    let mut spans = Vec::new();
    // The number of the line that holds byte `seen`, counted from 1.
    let mut line = first_line + 1;
    let mut seen = 0usize;
    // `units` is how many UTF-16 code units the line has in front of byte
    // `counted`.
    let mut counted = 0usize;
    let mut units = 0u64;
    for found in pattern.find_iter(bytes) {
        if spans.len() == limit {
            return (spans, true);
        }
        for feed in memchr::memchr_iter(b'\n', &bytes[seen..found.start()]) {
            line += 1;
            counted = seen + feed + 1;
            units = 0;
        }
        seen = found.start();
        units += utf16_len(&bytes[counted..found.start()]);
        let column = units;
        units += utf16_len(&bytes[found.start()..found.end()]);
        counted = found.end();
        spans.push(FoundSpan {
            line,
            column,
            end_column: units,
        });
    }
    (spans, false)
}

impl FileMap {
    /// A map of a file of no bytes, to which `scan` adds what it reads.
    /// `chunk_bytes` is the most bytes a chunk holds, and `counted` counts
    /// the bytes that are read with the map.
    fn empty(chunk_bytes: u64, counted: Arc<AtomicU64>) -> FileMap {
        FileMap {
            generation: NEXT_GENERATION.fetch_add(1, Ordering::SeqCst),
            chunk_bytes,
            len: 0,
            modified: 0,
            offsets: vec![0],
            first_lines: vec![0],
            feeds: 0,
            last_end: 0,
            head: Vec::new(),
            tail: Vec::new(),
            counted,
        }
    }

    /// Reads up to `len` bytes of `file` from byte `start` on. The answer
    /// is shorter when the file ends before that.
    fn read_at(
        &self,
        file: &mut File,
        start: u64,
        len: u64,
    ) -> io::Result<Vec<u8>> {
        file.seek(SeekFrom::Start(start))?;
        let mut bytes = Vec::with_capacity(len as usize);
        file.take(len).read_to_end(&mut bytes)?;
        self.counted
            .fetch_add(bytes.len() as u64, Ordering::Relaxed);
        Ok(bytes)
    }

    /// Called when a line that ends at byte `end` has been read. When the
    /// last chunk would be longer than `chunk_bytes` with that line, and
    /// the chunk holds a line already, the line starts a new chunk.
    fn start_chunk_if_full(&mut self, end: u64) {
        let start = self.offsets[self.offsets.len() - 1];
        if end - start > self.chunk_bytes && self.last_end > start {
            self.offsets.push(self.last_end);
            self.first_lines.push(self.feeds);
        }
    }

    /// Reads `file` from byte `self.len` to its end and adds the chunks it
    /// finds to the map. Fails for a file that is not text: one with a NUL
    /// byte in its first 8 KB, as `Workspace::read_text` decides it.
    fn scan(&mut self, file: &mut File) -> Result<()> {
        file.seek(SeekFrom::Start(self.len)).map_err(read_error)?;
        let mut buffer = vec![0u8; READ_STEP_BYTES];
        loop {
            let got = file.read(&mut buffer).map_err(read_error)?;
            if got == 0 {
                break;
            }
            let part = &buffer[..got];
            self.counted.fetch_add(got as u64, Ordering::Relaxed);
            if self.head.len() < HEAD_BYTES {
                let more = part.len().min(HEAD_BYTES - self.head.len());
                self.head.extend_from_slice(&part[..more]);
            }
            if self.len < 8192 {
                let checked = part.len().min((8192 - self.len) as usize);
                if part[..checked].contains(&0) {
                    return Err(AppError::new(
                        "binary_file",
                        "This file is not text, so there is no source to show.",
                    ));
                }
            }
            for at in memchr::memchr_iter(b'\n', part) {
                let end = self.len + at as u64 + 1;
                self.start_chunk_if_full(end);
                self.feeds += 1;
                self.last_end = end;
            }
            // The last bytes read so far, for `only_added_to`.
            if got as u64 >= TAIL_BYTES {
                self.tail = part[got - TAIL_BYTES as usize..].to_vec();
            } else {
                self.tail.extend_from_slice(part);
                let extra = self.tail.len().saturating_sub(TAIL_BYTES as usize);
                self.tail.drain(..extra);
            }
            self.len += got as u64;
        }
        // The text after the last line feed is a line as well.
        if self.len > self.last_end {
            self.start_chunk_if_full(self.len);
        }
        Ok(())
    }

    /// Maps the file at `path` from its start, with chunks of at most
    /// `chunk_bytes` bytes.
    #[cfg(test)]
    fn build(path: &Path, chunk_bytes: u64) -> Result<FileMap> {
        FileMap::build_counted(path, chunk_bytes, Arc::default())
    }

    /// `build`, with the bytes that are read counted in `counted`.
    fn build_counted(
        path: &Path,
        chunk_bytes: u64,
        counted: Arc<AtomicU64>,
    ) -> Result<FileMap> {
        let (_, modified) = facts_of(path)?;
        let mut file = File::open(path).map_err(read_error)?;
        let mut map = FileMap::empty(chunk_bytes, counted);
        map.scan(&mut file)?;
        map.modified = modified;
        Ok(map)
    }

    /// True when the file at `path`, which is `len` bytes long now, was
    /// only added to at its end since this map was made.
    ///
    /// That is taken to be so when the file is longer than it was, and the
    /// bytes this map remembers from its start and from its end
    /// ([`HEAD_BYTES`], [`TAIL_BYTES`]) are still at the same places. The
    /// bytes between them are not read. A file that is longer, with the
    /// same start and the same end as before and a change between them,
    /// is therefore taken as only added to.
    fn only_added_to(&self, path: &Path, len: u64) -> bool {
        if len <= self.len {
            return false;
        }
        let Ok(mut file) = File::open(path) else {
            return false;
        };
        let same = |file: &mut File, start: u64, known: &[u8]| {
            self.read_at(file, start, known.len() as u64)
                .is_ok_and(|now| now == known)
        };
        // A file of no more than `HEAD_BYTES` is all in `head`.
        same(&mut file, 0, &self.head)
            && (self.len <= HEAD_BYTES as u64
                || same(
                    &mut file,
                    self.len - self.tail.len() as u64,
                    &self.tail,
                ))
    }

    /// How many lines the file has.
    pub fn lines(&self) -> u64 {
        if self.len == 0 || self.last_end != self.len {
            self.feeds + 1
        } else {
            self.feeds
        }
    }

    /// The size of the file in bytes.
    pub fn bytes(&self) -> u64 {
        self.len
    }

    /// The number of the first line of every chunk, counted from 0.
    pub fn first_lines(&self) -> &[u64] {
        &self.first_lines
    }

    /// A text that names the file this map is of, in the state it was
    /// mapped from its start. A map that was made longer, because its file
    /// was only added to, has the same stamp as before. A map that was
    /// made from the start of a changed file has another one.
    pub fn stamp(&self) -> String {
        self.generation.to_string()
    }

    /// True when the last line of the file ends with a line feed. False
    /// for an empty file.
    pub fn final_feed(&self) -> bool {
        self.len > 0 && self.last_end == self.len
    }

    /// True when `file` is still the file this map was made from, as far
    /// as can be told without reading all of it: it has the size and the
    /// time of its last change it had when it was mapped, and the bytes
    /// this map remembers from its start and from its end ([`HEAD_BYTES`],
    /// [`TAIL_BYTES`]) are still there. `Workspace::save_pieces` asks this
    /// before it copies lines of the file by their place in this map.
    pub(crate) fn is_of(&self, file: &mut File) -> bool {
        let Ok(meta) = file.metadata() else {
            return false;
        };
        let modified = meta
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |since| since.as_nanos());
        if meta.len() != self.len || modified != self.modified {
            return false;
        }
        let same = |file: &mut File, start: u64, known: &[u8]| {
            self.read_at(file, start, known.len() as u64)
                .is_ok_and(|now| now == known)
        };
        same(file, 0, &self.head)
            && same(file, self.len - self.tail.len() as u64, &self.tail)
    }

    /// The byte of `file` at which each of `lines` starts. `lines` are
    /// numbers of lines counted from 0, in rising order. The number of
    /// lines of the file stands for the end of the file.
    ///
    /// The map says where chunks start, and not lines. A chunk that holds
    /// one of `lines` at another place than its start is read once, and
    /// all of `lines` in it are found in that one pass.
    pub(crate) fn starts_of(
        &self,
        file: &mut File,
        lines: &[u64],
    ) -> io::Result<Vec<u64>> {
        let mut starts = Vec::with_capacity(lines.len());
        // The chunk that was read last: its number, its bytes, and a line
        // of it that was found already with the byte at which it starts.
        let mut held: Option<(usize, Vec<u8>, usize, usize)> = None;
        for &line in lines {
            if line >= self.lines() {
                starts.push(self.len);
                continue;
            }
            let chunk = self.chunk_of(line);
            let (start, end) = self.bounds_of(chunk);
            let within = (line - self.first_lines[chunk]) as usize;
            if within == 0 {
                starts.push(start);
                continue;
            }
            if held.as_ref().is_none_or(|(number, ..)| *number != chunk) {
                let bytes = self.read_at(file, start, end - start)?;
                held = Some((chunk, bytes, 0, 0));
            }
            let (_, bytes, at_line, at_byte) =
                held.as_mut().expect("the chunk was read");
            while *at_line < within {
                match memchr::memchr(b'\n', &bytes[*at_byte..]) {
                    Some(feed) => *at_byte += feed + 1,
                    None => *at_byte = bytes.len(),
                }
                *at_line += 1;
            }
            starts.push(start + *at_byte as u64);
        }
        Ok(starts)
    }

    /// The byte at which chunk `chunk` starts, and the byte after its
    /// last.
    fn bounds_of(&self, chunk: usize) -> (u64, u64) {
        let end = self.offsets.get(chunk + 1).copied().unwrap_or(self.len);
        (self.offsets[chunk], end)
    }

    /// How many lines chunk `chunk` holds.
    fn lines_in(&self, chunk: usize) -> u64 {
        let next = self.first_lines.get(chunk + 1).copied();
        next.unwrap_or(self.lines()) - self.first_lines[chunk]
    }

    /// The chunk that holds line `line`, counted from 0.
    fn chunk_of(&self, line: u64) -> usize {
        self.first_lines.partition_point(|first| *first <= line) - 1
    }

    /// The bytes of chunk `chunk`, read from `file`. The second answer is
    /// true for a chunk that is one line longer than `chunk_bytes`. Only
    /// the first `chunk_bytes` bytes of that line are read, and its line
    /// feed is added to them when it has one.
    fn bytes_of(
        &self,
        file: &mut File,
        chunk: usize,
    ) -> io::Result<(Vec<u8>, bool)> {
        let (start, end) = self.bounds_of(chunk);
        let last = chunk + 1 == self.offsets.len();
        if end - start <= self.chunk_bytes {
            return Ok((self.read_at(file, start, end - start)?, false));
        }
        let mut bytes = self.read_at(file, start, self.chunk_bytes)?;
        if !last || self.last_end == self.len {
            bytes.push(b'\n');
        }
        Ok((bytes, true))
    }

    /// Chunk `chunk` of the file at `path`. The answer has an empty text
    /// when the file has no such chunk.
    ///
    /// With `from`, the text starts at that byte of the file and not at
    /// the start of the chunk. `from` is the `tail` of an earlier answer
    /// for this chunk, and the file has grown since. `from` is not used
    /// for a chunk that is one line longer than a chunk may be, and when it
    /// is outside the chunk.
    pub fn read(
        &self,
        path: &Path,
        chunk: u64,
        from: Option<u64>,
    ) -> Result<FileChunk> {
        let mut answer = FileChunk {
            stamp: self.stamp(),
            chunk,
            text: String::new(),
            cut: Vec::new(),
            start: self.len,
            end: self.len,
            tail: self.len,
        };
        let at = chunk as usize;
        if at >= self.offsets.len() {
            return Ok(answer);
        }
        let (start, end) = self.bounds_of(at);
        let mut file = File::open(path).map_err(read_error)?;
        let whole = end - start <= self.chunk_bytes;
        let (first, bytes) = match from {
            Some(from) if whole && (start..=end).contains(&from) => {
                let bytes = self
                    .read_at(&mut file, from, end - from)
                    .map_err(read_error)?;
                (from, bytes)
            }
            _ => {
                let (bytes, cut) =
                    self.bytes_of(&mut file, at).map_err(read_error)?;
                if cut {
                    answer.cut.push(self.first_lines[at] + 1);
                }
                (start, bytes)
            }
        };
        answer.start = first;
        answer.end = end;
        answer.tail = match memchr::memrchr(b'\n', &bytes) {
            // The text ends with a line feed, which for a line that is
            // longer than a chunk may be is the one `bytes_of` added.
            Some(feed) if feed + 1 == bytes.len() => end,
            Some(feed) => first + feed as u64 + 1,
            None => first,
        };
        answer.text = String::from_utf8_lossy(&bytes).into_owned();
        Ok(answer)
    }

    /// Calls `each` with every chunk of the file at `path`, in order: the
    /// number of the chunk and its bytes. It stops early when `each`
    /// returns false.
    fn each_chunk(
        &self,
        path: &Path,
        mut each: impl FnMut(usize, &[u8]) -> bool,
    ) -> Result<()> {
        let mut file = File::open(path).map_err(read_error)?;
        for chunk in 0..self.offsets.len() {
            let (bytes, _) =
                self.bytes_of(&mut file, chunk).map_err(read_error)?;
            if !each(chunk, &bytes) {
                break;
            }
        }
        Ok(())
    }

    /// How many lines of the file end with a line feed. Such a line does
    /// not change any more in a file that is only added to.
    pub fn whole_lines(&self) -> u64 {
        self.feeds
    }

    /// The byte after the last line feed of the file, or 0 when the file
    /// holds no line feed.
    pub fn whole_end(&self) -> u64 {
        self.last_end
    }

    /// The last line of the file when it has no line feed yet, and `None`
    /// when the file ends with a line feed or is empty. At most the first
    /// `chunk_bytes` bytes of the line are given.
    pub fn unfinished_line(&self, path: &Path) -> Result<Option<Vec<u8>>> {
        if self.len <= self.last_end {
            return Ok(None);
        }
        let mut file = File::open(path).map_err(read_error)?;
        let len = (self.len - self.last_end).min(self.chunk_bytes);
        let bytes = self
            .read_at(&mut file, self.last_end, len)
            .map_err(read_error)?;
        Ok(Some(bytes))
    }

    /// Reads the lines of the file at `path` that end with a line feed,
    /// from byte `from` on, one chunk at a time. `from` is the byte at
    /// which a line starts, such as 0 or what `each` was given as `end`.
    ///
    /// `each` is called with the lines of a chunk as they are in the file,
    /// and with the byte of the file after them. Of a line that is longer
    /// than a chunk may be, `each` gets the start and a line feed. The
    /// reading stops when `each` returns false.
    pub fn each_whole_lines(
        &self,
        path: &Path,
        from: u64,
        mut each: impl FnMut(&[u8], u64) -> bool,
    ) -> Result<()> {
        if from >= self.last_end {
            return Ok(());
        }
        let mut file = File::open(path).map_err(read_error)?;
        let first = self.offsets.partition_point(|start| *start <= from) - 1;
        for chunk in first..self.offsets.len() {
            let (start, end) = self.bounds_of(chunk);
            let start = start.max(from);
            let end = end.min(self.last_end);
            if start >= end {
                break;
            }
            let long = end - start > self.chunk_bytes;
            let len = (end - start).min(self.chunk_bytes);
            let mut bytes =
                self.read_at(&mut file, start, len).map_err(read_error)?;
            if long {
                bytes.push(b'\n');
            }
            if !each(&bytes, end) {
                break;
            }
        }
        Ok(())
    }

    /// The text of each of `lines`, which are numbers of lines counted
    /// from 0 in rising order, without their line feeds. A line the file
    /// does not have gives an empty text. A chunk that holds several of
    /// the lines is read once.
    pub fn texts_of(&self, path: &Path, lines: &[u64]) -> Result<Vec<String>> {
        let mut texts = Vec::with_capacity(lines.len());
        let mut file = File::open(path).map_err(read_error)?;
        // The chunk that was read last: its number, its bytes, and a line
        // of it that was found already with the byte at which it starts.
        // The next line is looked for from there on.
        let mut held: Option<(usize, Vec<u8>, usize, usize)> = None;
        for &line in lines {
            if line >= self.lines() {
                texts.push(String::new());
                continue;
            }
            let chunk = self.chunk_of(line);
            if held.as_ref().is_none_or(|(number, ..)| *number != chunk) {
                let (bytes, _) =
                    self.bytes_of(&mut file, chunk).map_err(read_error)?;
                held = Some((chunk, bytes, 0, 0));
            }
            let (_, bytes, at_line, at_byte) =
                held.as_mut().expect("the chunk was read");
            let within = (line - self.first_lines[chunk]) as usize;
            if within < *at_line {
                (*at_line, *at_byte) = (0, 0);
            }
            while *at_line < within {
                match memchr::memchr(b'\n', &bytes[*at_byte..]) {
                    Some(feed) => *at_byte += feed + 1,
                    None => *at_byte = bytes.len(),
                }
                *at_line += 1;
            }
            let rest = &bytes[*at_byte..];
            let end = memchr::memchr(b'\n', rest).unwrap_or(rest.len());
            let text = &rest[..end];
            let text = text.strip_suffix(b"\r").unwrap_or(text);
            texts.push(String::from_utf8_lossy(text).into_owned());
        }
        Ok(texts)
    }

    /// The text of line `line`, counted from 1, without its line feed. An
    /// empty text for a line the file does not have.
    fn line_text(&self, path: &Path, line: u64) -> Result<String> {
        if line == 0 || line > self.lines() {
            return Ok(String::new());
        }
        let chunk = self.chunk_of(line - 1);
        let mut file = File::open(path).map_err(read_error)?;
        let (bytes, _) = self.bytes_of(&mut file, chunk).map_err(read_error)?;
        let within = (line - 1 - self.first_lines[chunk]) as usize;
        let text = bytes.split(|byte| *byte == b'\n').nth(within);
        Ok(String::from_utf8_lossy(text.unwrap_or_default()).into_owned())
    }

    /// Searches the whole file at `path` for `query` and says how many
    /// places each chunk holds. Capital and small letters count as the same
    /// unless `match_case` is true. The places on one line do not overlap,
    /// and an empty `query` has none.
    ///
    /// `superseded` is asked before every chunk. When it answers true the
    /// search stops and the summary says so.
    pub fn find(
        &self,
        path: &Path,
        query: &str,
        match_case: bool,
        superseded: impl Fn() -> bool,
    ) -> Result<FindSummary> {
        let mut summary = FindSummary {
            stamp: self.stamp(),
            ..FindSummary::default()
        };
        let Some(pattern) = pattern_of(query, match_case)? else {
            return Ok(summary);
        };
        match self.find_on(path, &pattern, FindBase::default(), superseded)? {
            Some((_, found)) => Ok(found),
            None => {
                summary.superseded = true;
                Ok(summary)
            }
        }
    }

    /// Searches the file at `path` for `pattern` from where `base` ends,
    /// and returns two results, or `None` when `superseded` answered true
    /// before a chunk was read.
    ///   - The first is `base` with the places of the whole lines that
    ///     were read now. A later search of the file, after it has grown,
    ///     goes on from it.
    ///   - The second is the summary for the interface. It also has the
    ///     places of the last line of the file when that line has no line
    ///     feed yet. That line is not in the first result, because it can
    ///     still become longer.
    ///
    /// With a `base` that was made for an earlier, shorter state of this
    /// file, only the bytes that were added since are read.
    fn find_on(
        &self,
        path: &Path,
        pattern: &regex::bytes::Regex,
        base: FindBase,
        superseded: impl Fn() -> bool,
    ) -> Result<Option<(FindBase, FindSummary)>> {
        let lines = self.lines();
        let mut found = base;
        let mut marked = found.marks_for(lines);
        let mut file = File::open(path).map_err(read_error)?;
        let first = self
            .offsets
            .partition_point(|start| *start <= found.scanned_to)
            - 1;
        for chunk in first..self.offsets.len() {
            if superseded() {
                return Ok(None);
            }
            let (start, end) = self.bounds_of(chunk);
            let from = start.max(found.scanned_to);
            // Whole lines only. Of a chunk that is one line longer than a
            // chunk may be, only the start that `read` gives out.
            let to = end.min(self.last_end).min(start + self.chunk_bytes);
            if to <= from {
                continue;
            }
            let first_line = if from == start {
                self.first_lines[chunk]
            } else {
                found.scanned_lines
            };
            let bytes = self
                .read_at(&mut file, from, to - from)
                .map_err(read_error)?;
            found.add(
                chunk as u64,
                &bytes,
                first_line,
                pattern,
                lines,
                &mut marked,
            );
        }
        found.scanned_to = self.last_end;
        found.scanned_lines = self.feeds;

        let mut all = found.clone();
        let chunk = self.offsets.len() - 1;
        let to = self.len.min(self.offsets[chunk] + self.chunk_bytes);
        if to > self.last_end {
            let bytes = self
                .read_at(&mut file, self.last_end, to - self.last_end)
                .map_err(read_error)?;
            all.add(
                chunk as u64,
                &bytes,
                self.feeds,
                pattern,
                lines,
                &mut marked,
            );
        }
        let summary = FindSummary {
            stamp: self.stamp(),
            total: all.total,
            capped: all.capped,
            superseded: false,
            chunks: all.chunks,
            ticks: all.ticks,
        };
        Ok(Some((found, summary)))
    }

    /// The places `query` stands in chunk `chunk` of the file at `path`,
    /// at most [`FIND_CHUNK_LIMIT`]. Only that chunk is read.
    pub fn find_in_chunk(
        &self,
        path: &Path,
        query: &str,
        match_case: bool,
        chunk: u64,
    ) -> Result<ChunkMatches> {
        let mut answer = ChunkMatches {
            stamp: self.stamp(),
            matches: Vec::new(),
        };
        let at = chunk as usize;
        let Some(pattern) = pattern_of(query, match_case)? else {
            return Ok(answer);
        };
        if at >= self.offsets.len() {
            return Ok(answer);
        }
        let mut file = File::open(path).map_err(read_error)?;
        let (bytes, _) = self.bytes_of(&mut file, at).map_err(read_error)?;
        let first = self.first_lines[at];
        answer.matches = spans_in(&bytes, first, &pattern, FIND_CHUNK_LIMIT).0;
        Ok(answer)
    }

    /// The bookmarks `marks` of the file at `path` after the file changed.
    /// Each bookmark has the line it was put on and the text that line had.
    ///   - A bookmark whose line still has the bookmark's text stays there.
    ///   - Otherwise it moves to the nearest line that has that text. Of
    ///     two lines equally near, it moves to the one further up.
    ///   - If no line has that text, or the text is empty or only spaces,
    ///     it stays on its line number and takes the text that line has
    ///     now. A number past the end of the file becomes the last line.
    ///
    /// Two bookmarks that come to the same line become one. The answer is
    /// ordered by line. This is `reanchored` of `ui/src/lib/bookmarks.ts`
    /// for a file that is not in memory as a whole. The whole file is read
    /// only when some bookmark is no longer on a line with its text.
    pub fn anchor(
        &self,
        path: &Path,
        marks: &[Bookmark],
    ) -> Result<Vec<Bookmark>> {
        let lines = self.lines();
        // For each bookmark, the line it is on now, or `None` while that is
        // not known.
        let mut placed: Vec<Option<u64>> = Vec::with_capacity(marks.len());
        // The bookmarks that look for their text, by that text.
        let mut wanted: HashMap<&str, Vec<usize>> = HashMap::new();
        for (at, mark) in marks.iter().enumerate() {
            if kept(&self.line_text(path, mark.line)?) == mark.text {
                placed.push(Some(mark.line));
                continue;
            }
            placed.push(None);
            if !mark.text.trim().is_empty() {
                wanted.entry(mark.text.as_str()).or_default().push(at);
            }
        }
        if !wanted.is_empty() {
            self.each_chunk(path, |chunk, bytes| {
                let texts = bytes
                    .split(|byte| *byte == b'\n')
                    .take(self.lines_in(chunk) as usize);
                for (within, text) in texts.enumerate() {
                    let text = kept(&String::from_utf8_lossy(text));
                    let Some(found) = wanted.get(text.as_str()) else {
                        continue;
                    };
                    let line = self.first_lines[chunk] + within as u64 + 1;
                    for &at in found {
                        let asked = marks[at].line;
                        let nearer = placed[at].is_none_or(|now| {
                            line.abs_diff(asked) < now.abs_diff(asked)
                        });
                        if nearer {
                            placed[at] = Some(line);
                        }
                    }
                }
                true
            })?;
        }
        let mut moved = Vec::with_capacity(marks.len());
        for (mark, line) in marks.iter().zip(placed) {
            let line = line.unwrap_or(mark.line.min(lines));
            if moved.iter().any(|one: &Bookmark| one.line == line) {
                continue;
            }
            moved.push(Bookmark {
                line,
                text: kept(&self.line_text(path, line)?),
            });
        }
        moved.sort_by_key(|mark| mark.line);
        Ok(moved)
    }
}

/// The first [`BOOKMARK_TEXT_UNITS`] UTF-16 code units of `text`: what a
/// bookmark keeps of the code of its line.
fn kept(text: &str) -> String {
    let mut units = 0;
    text.chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= BOOKMARK_TEXT_UNITS
        })
        .collect()
}

/// What [`FileMaps::follow`] found out about a file since it was mapped.
#[derive(Debug, Clone)]
pub enum Followed {
    /// The file has the size and the time of its last change it had.
    Same,
    /// The file was only added to at its end. This is its map now, which
    /// has the stamp the map had before.
    Grew(Arc<FileMap>),
    /// The file changed in another way than by being added to at its end.
    /// It was not mapped again.
    Rewritten,
    /// The file is not there any more.
    Gone,
    /// No map with the stamp that was asked about is kept, so nothing can
    /// be said about what happened to the file since.
    Unknown,
}

/// What a kept result of a search was made for: the file, the stamp of its
/// map, the text that was searched for, and whether capital letters were
/// told from small ones.
type FindKey = (PathBuf, String, String, bool);

/// A kept result of a search.
struct KeptFind {
    /// How many bytes the file had when it was searched.
    len: u64,
    /// What the search found in the whole lines of the file. The search
    /// of the same file after it has grown goes on from it.
    base: FindBase,
    /// The answer for the interface.
    summary: Arc<FindSummary>,
}

/// The maps of the large files the source view asked about last, the
/// results of the searches it made in them, and the number of the search
/// that was started last.
pub struct FileMaps {
    /// The most bytes a chunk of a map made here holds.
    chunk_bytes: u64,
    /// The maps by the path of their file. The one used last is last.
    kept: Mutex<Vec<(PathBuf, Arc<FileMap>)>>,
    /// The results of searches. The one used last is last. Together they
    /// take at most [`FIND_CACHE_BYTES`] of memory.
    finds: Mutex<Vec<(FindKey, KeptFind)>>,
    /// The number the interface gave the search it started last. A search
    /// with a smaller number stops.
    last_search: AtomicU64,
    /// Counts the bytes that are read from files with the maps made here.
    read: Arc<AtomicU64>,
    /// The files whose maps are never dropped to make room for another (see
    /// [`FileMaps::pin`]).
    pinned: Mutex<Vec<PathBuf>>,
}

impl Default for FileMaps {
    fn default() -> FileMaps {
        FileMaps::with_chunks_of(CHUNK_BYTES)
    }
}

/// About how many bytes of memory a kept result of a search takes.
fn size_of(key: &FindKey, kept: &KeptFind) -> usize {
    let entries = kept.base.chunks.len()
        + kept.base.ticks.len()
        + kept.summary.chunks.len()
        + kept.summary.ticks.len();
    256 + key.0.as_os_str().len() + key.2.len() + entries * 16
}

impl FileMaps {
    /// Maps whose chunks hold at most `chunk_bytes` bytes.
    pub fn with_chunks_of(chunk_bytes: u64) -> FileMaps {
        FileMaps {
            chunk_bytes,
            kept: Mutex::new(Vec::new()),
            finds: Mutex::new(Vec::new()),
            last_search: AtomicU64::new(0),
            read: Arc::default(),
            pinned: Mutex::new(Vec::new()),
        }
    }

    /// Names the files whose maps are kept however many other files are
    /// mapped after them. The app names the log files that are on screen, so
    /// that following them never maps them again from their start.
    pub fn pin(&self, paths: Vec<PathBuf>) {
        *self.pinned.lock().expect("the pin lock is not poisoned") = paths;
    }

    /// The files that [`FileMaps::pin`] named last.
    pub fn pinned(&self) -> Vec<PathBuf> {
        self.pinned
            .lock()
            .expect("the pin lock is not poisoned")
            .clone()
    }

    /// Keeps `map` as the map of the file at `path`, in place of the one
    /// that was kept for it. When more than [`KEPT_MAPS`] maps are kept,
    /// the one that was used longest ago is dropped, unless it is the map
    /// of a pinned file. The results of the searches that were made in
    /// the file with another stamp are dropped.
    fn keep(&self, path: &Path, map: &Arc<FileMap>) {
        let pinned = self.pinned();
        let mut kept = self.kept.lock().expect("the map lock is not poisoned");
        kept.retain(|(of, _)| of != path);
        kept.push((path.to_path_buf(), map.clone()));
        if kept.len() > KEPT_MAPS {
            let oldest = kept
                .iter()
                .position(|(of, _)| !pinned.contains(of))
                .unwrap_or(0);
            kept.remove(oldest);
        }
        drop(kept);
        let stamp = map.stamp();
        self.finds
            .lock()
            .expect("the search lock is not poisoned")
            .retain(|(key, _)| key.0 != path || key.1 == stamp);
    }

    /// `map` made longer by what was added to the file at `path` since
    /// `map` was made. `modified` is when the file was changed last.
    fn longer(
        &self,
        map: &FileMap,
        path: &Path,
        modified: u128,
    ) -> Result<Arc<FileMap>> {
        let mut longer = map.clone();
        let mut file = File::open(path).map_err(read_error)?;
        longer.scan(&mut file)?;
        longer.modified = modified;
        Ok(Arc::new(longer))
    }

    /// Says what happened to the file at `path` since the map with the
    /// stamp `stamp` was made or made longer, for a view that follows a
    /// log file.
    ///
    /// A file that was only added to is mapped from where its map ended,
    /// as [`FileMaps::of`] does. A file that changed in any other way is
    /// not mapped again here: the answer is [`Followed::Rewritten`], and
    /// the map that is kept stays as it is. So a file that is written
    /// over again and again costs one look at its size, its start and its
    /// end each time, and is never read from start to end because of it.
    pub fn follow(&self, path: &Path, stamp: &str) -> Result<Followed> {
        let Some(map) = self.kept_with(path, stamp) else {
            return Ok(Followed::Unknown);
        };
        let Ok((len, modified)) = facts_of(path) else {
            return Ok(Followed::Gone);
        };
        if map.len == len && map.modified == modified {
            return Ok(Followed::Same);
        }
        if !map.only_added_to(path, len) {
            return Ok(Followed::Rewritten);
        }
        let longer = self.longer(&map, path, modified)?;
        self.keep(path, &longer);
        Ok(Followed::Grew(longer))
    }

    /// How many bytes were read from files with the maps made here: to
    /// map them, to read their chunks and to search them. The tests check
    /// with it that a file which is added to is not read again from its
    /// start.
    pub fn bytes_read(&self) -> u64 {
        self.read.load(Ordering::Relaxed)
    }

    /// The map of the file at `path` as the file is now.
    ///   - A file that has the size and the time of its last change it had
    ///     when it was mapped keeps its map.
    ///   - A file that was only added to at its end
    ///     ([`FileMap::only_added_to`]) is mapped from where its map ended.
    ///     The map has the same stamp as before, and the results of the
    ///     searches that were made in the file are kept.
    ///   - Any other file is mapped from its start: one that was not
    ///     mapped before, one that is shorter than it was, one that has
    ///     its size with another time of its last change, and one whose
    ///     start or end is not what it was. Its map has a new stamp, and
    ///     the results of the searches that were made in the file with
    ///     another stamp are dropped.
    ///
    /// The lock is not held while a file is read, so reading a large file
    /// does not keep the chunks of another file waiting.
    pub fn of(&self, path: &Path) -> Result<Arc<FileMap>> {
        let (len, modified) = facts_of(path)?;
        let known = {
            let kept = self.kept.lock().expect("the map lock is not poisoned");
            kept.iter()
                .find(|(of, _)| of == path)
                .map(|(_, map)| map.clone())
        };
        let map = match known {
            Some(map) if map.len == len && map.modified == modified => map,
            Some(map) if map.only_added_to(path, len) => {
                self.longer(&map, path, modified)?
            }
            _ => Arc::new(FileMap::build_counted(
                path,
                self.chunk_bytes,
                self.read.clone(),
            )?),
        };
        self.keep(path, &map);
        Ok(map)
    }

    /// Maps the file at `path` from its start, whatever map is kept for
    /// it, and keeps the new map in place of that one. The new map has a
    /// new stamp. `Workspace::save_pieces` calls this after it wrote the
    /// file: a file that was written within the same tick of the clock of
    /// the file system, with the size it had, would otherwise keep its old
    /// map.
    pub fn remap(&self, path: &Path) -> Result<Arc<FileMap>> {
        let map = Arc::new(FileMap::build_counted(
            path,
            self.chunk_bytes,
            self.read.clone(),
        )?);
        self.keep(path, &map);
        Ok(map)
    }

    /// The map of the file at `path` that is kept here, if its stamp is
    /// `stamp`. The file is not looked at, so the file on disk may have
    /// grown or changed since the map was made.
    ///
    /// The source view reads the chunks of a file with this, so that
    /// reading a chunk does not ask the disk how the file is each time.
    pub fn kept_with(&self, path: &Path, stamp: &str) -> Option<Arc<FileMap>> {
        let kept = self.kept.lock().expect("the map lock is not poisoned");
        kept.iter()
            .find(|(of, map)| of == path && map.stamp() == stamp)
            .map(|(_, map)| map.clone())
    }

    /// Searches the file at `path`, whose map is `map`, for `query` (see
    /// [`FileMap::find`]).
    ///
    /// The result is kept.
    ///   - The same search of the file at the same size is answered with
    ///     the kept result, and the file is not read.
    ///   - The same search of the file after it has grown reads only the
    ///     bytes that were added, and adds what it finds in them to the
    ///     kept result.
    ///
    /// When the kept results take more than [`FIND_CACHE_BYTES`] together,
    /// the ones that were used longest ago are dropped. `FileMaps::of`
    /// drops the results of a file that got another stamp.
    ///
    /// `ticket` is a number the interface counts up for each search it
    /// starts. A search stops when one with a greater number has been
    /// started. A search that stopped early is not kept.
    pub fn find(
        &self,
        path: &Path,
        map: &FileMap,
        query: &str,
        match_case: bool,
        ticket: u64,
    ) -> Result<Arc<FindSummary>> {
        self.last_search.fetch_max(ticket, Ordering::SeqCst);
        let key: FindKey = (
            path.to_path_buf(),
            map.stamp(),
            query.to_string(),
            match_case,
        );
        let mut base = FindBase::default();
        {
            let mut finds =
                self.finds.lock().expect("the search lock is not poisoned");
            if let Some(at) = finds.iter().position(|(of, _)| *of == key) {
                let known = finds.remove(at);
                let summary =
                    (known.1.len == map.len).then(|| known.1.summary.clone());
                if known.1.len < map.len {
                    base = known.1.base.clone();
                }
                finds.push(known);
                if let Some(summary) = summary {
                    return Ok(summary);
                }
            }
        }
        let stopped = |superseded| {
            Arc::new(FindSummary {
                stamp: map.stamp(),
                superseded,
                ..FindSummary::default()
            })
        };
        let Some(pattern) = pattern_of(query, match_case)? else {
            return Ok(stopped(false));
        };
        let superseded = || self.last_search.load(Ordering::SeqCst) > ticket;
        let Some((base, summary)) =
            map.find_on(path, &pattern, base, superseded)?
        else {
            return Ok(stopped(true));
        };
        let summary = Arc::new(summary);
        let mut finds =
            self.finds.lock().expect("the search lock is not poisoned");
        // A result for a longer state of the file, which another search
        // kept meanwhile, is not replaced by this one.
        if finds
            .iter()
            .any(|(of, kept)| *of == key && kept.len > map.len)
        {
            return Ok(summary);
        }
        finds.retain(|(of, _)| *of != key);
        let kept = KeptFind {
            len: map.len,
            base,
            summary: summary.clone(),
        };
        finds.push((key, kept));
        let mut size: usize =
            finds.iter().map(|(key, kept)| size_of(key, kept)).sum();
        while size > FIND_CACHE_BYTES && finds.len() > 1 {
            let (key, dropped) = finds.remove(0);
            size -= size_of(&key, &dropped);
        }
        Ok(summary)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file_with(text: &[u8]) -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("file.txt");
        fs::write(&path, text).unwrap();
        (dir, path)
    }

    fn mark(line: u64, text: &str) -> Bookmark {
        Bookmark {
            line,
            text: text.to_string(),
        }
    }

    fn span(line: u64, column: u64, end_column: u64) -> FoundSpan {
        FoundSpan {
            line,
            column,
            end_column,
        }
    }

    /// The texts of all chunks of the file at `path`, in order.
    fn chunk_texts(map: &FileMap, path: &Path) -> Vec<String> {
        (0..map.first_lines().len() as u64)
            .map(|chunk| map.read(path, chunk, None).unwrap().text)
            .collect()
    }

    #[test]
    fn lines_are_counted_as_the_interface_counts_them() {
        for (text, lines) in [
            ("", 1),
            ("a", 1),
            ("a\n", 1),
            ("a\nb", 2),
            ("a\n\n", 2),
            ("\n", 1),
            ("a\r\nb\r\n", 2),
        ] {
            let (_dir, path) = file_with(text.as_bytes());
            let map = FileMap::build(&path, CHUNK_BYTES).unwrap();
            assert_eq!(map.lines(), lines, "{text:?}");
            assert_eq!(chunk_texts(&map, &path), vec![text], "{text:?}");
        }
    }

    #[test]
    fn a_chunk_holds_whole_lines_and_is_no_longer_than_its_limit() {
        let text: String = (0..2000).map(|n| format!("line {n}\n")).collect();
        let (_dir, path) = file_with(text.as_bytes());
        let map = FileMap::build(&path, 64).unwrap();
        assert_eq!(map.lines(), 2000);
        let chunks = chunk_texts(&map, &path);
        assert!(chunks.len() > 200);
        assert_eq!(chunks.concat(), text);
        let mut line = 0;
        for (at, chunk) in chunks.iter().enumerate() {
            assert!(chunk.len() <= 64 && chunk.ends_with('\n'));
            let last = at + 1 == chunks.len();
            assert!(last || chunk.len() > 64 - 10, "chunk {at} is filled");
            assert_eq!(map.first_lines()[at], line);
            assert!(chunk.starts_with(&format!("line {line}\n")));
            assert_eq!(map.chunk_of(line), at);
            line += chunk.lines().count() as u64;
            assert_eq!(map.chunk_of(line - 1), at);
        }
        assert_eq!(map.line_text(&path, 1024).unwrap(), "line 1023");
        assert_eq!(map.line_text(&path, 2001).unwrap(), "");
        assert_eq!(map.read(&path, 9999, None).unwrap().text, "");
    }

    #[test]
    fn the_last_line_without_a_line_feed_is_in_a_chunk_too() {
        let (_dir, path) = file_with(b"0123456789\nabcdefghij\nlast");
        let map = FileMap::build(&path, 16).unwrap();
        assert_eq!(
            chunk_texts(&map, &path),
            vec!["0123456789\n", "abcdefghij\nlast"]
        );
        assert_eq!(map.lines(), 3);
        assert_eq!(map.line_text(&path, 3).unwrap(), "last");
        // A last line that does not fit is a chunk of its own.
        let (_dir, path) = file_with(b"0123456789\nabcdefghij\nlast one");
        let map = FileMap::build(&path, 16).unwrap();
        assert_eq!(
            chunk_texts(&map, &path),
            vec!["0123456789\n", "abcdefghij\n", "last one"]
        );
    }

    #[test]
    fn a_line_longer_than_a_chunk_is_a_chunk_of_its_own_and_is_cut() {
        let mut text = b"short\n".to_vec();
        text.extend_from_slice(&[b'x'; 40]);
        text.extend_from_slice(b"\nend\n");
        let (_dir, path) = file_with(&text);
        let map = FileMap::build(&path, 16).unwrap();
        assert_eq!(map.lines(), 3);
        assert_eq!(map.first_lines(), &[0, 1, 2]);
        let long = map.read(&path, 1, None).unwrap();
        assert_eq!(long.text, format!("{}\n", "x".repeat(16)));
        assert_eq!(long.cut, vec![2]);
        assert_eq!(map.read(&path, 0, None).unwrap().cut, Vec::<u64>::new());
        assert_eq!(map.read(&path, 2, None).unwrap().text, "end\n");
        // A file that is one long line without a line feed.
        let (_dir, path) = file_with(&[b'y'; 40]);
        let map = FileMap::build(&path, 16).unwrap();
        let only = map.read(&path, 0, None).unwrap();
        assert_eq!((map.lines(), only.text.len()), (1, 16));
        assert_eq!(only.cut, vec![1]);
    }

    #[test]
    fn a_file_that_is_not_text_is_refused() {
        let (_dir, path) = file_with(b"ab\0cd\n");
        let refused = FileMap::build(&path, CHUNK_BYTES).unwrap_err();
        assert_eq!(refused.code, "binary_file");
    }

    /// Adds `text` to the end of the file at `path`.
    fn append(path: &Path, text: &[u8]) {
        let mut file = fs::OpenOptions::new().append(true).open(path).unwrap();
        io::Write::write_all(&mut file, text).unwrap();
    }

    #[test]
    fn a_file_that_is_only_added_to_keeps_its_stamp() {
        let (_dir, path) = file_with(b"one\ntwo\n");
        let maps = FileMaps::default();
        let first = maps.of(&path).unwrap();
        assert!(Arc::ptr_eq(&first, &maps.of(&path).unwrap()));
        append(&path, b"three\n");
        let second = maps.of(&path).unwrap();
        assert_eq!(second.lines(), 3);
        assert_eq!(first.stamp(), second.stamp());
        // The map that is kept under the stamp is the longer one.
        let kept = maps.kept_with(&path, &first.stamp()).unwrap();
        assert_eq!(
            kept.read(&path, 0, None).unwrap().text,
            "one\ntwo\nthree\n"
        );
    }

    #[test]
    fn a_file_that_changed_in_another_way_gets_another_stamp() {
        let maps = FileMaps::default();
        // Every text is what the file holds after "one\ntwo\n".
        let changes: [(&str, &[u8]); 4] = [
            ("shorter", b"one\n"),
            ("another start", b"ONE\ntwo\nthree\n"),
            ("another end", b"one\nTWO\nthree\n"),
            ("the same size, written again", b"one\nTWO\n"),
        ];
        for (what, text) in changes {
            let (_dir, path) = file_with(b"one\ntwo\n");
            let before = maps.of(&path).unwrap();
            // The time of the last change has a coarse grain on some
            // file systems.
            std::thread::sleep(std::time::Duration::from_millis(20));
            fs::write(&path, text).unwrap();
            let after = maps.of(&path).unwrap();
            assert_ne!(before.stamp(), after.stamp(), "{what}");
            assert!(maps.kept_with(&path, &before.stamp()).is_none());
        }
    }

    #[test]
    fn a_file_that_grew_is_mapped_from_where_its_map_ended() {
        let line = "a line of a log file that is added to\n";
        let lines = 4 * CHUNK_BYTES as usize / line.len() + 10;
        let (_dir, path) = file_with(line.repeat(lines).as_bytes());
        let before = FileMap::build(&path, CHUNK_BYTES).unwrap();
        assert_eq!(before.lines(), lines as u64);
        assert!(before.first_lines().len() >= 4);

        append(&path, b"added\nlast, without a feed");
        let (len, _) = facts_of(&path).unwrap();
        assert!(before.only_added_to(&path, len));
        let mut after = before.clone();
        after.scan(&mut File::open(&path).unwrap()).unwrap();
        assert_eq!(after.lines(), lines as u64 + 2);
        let end = chunk_texts(&after, &path).pop().unwrap();
        assert!(end.ends_with("added to\nadded\nlast, without a feed"));
        // The same map as one made from the start of the file.
        let whole = FileMap::build(&path, CHUNK_BYTES).unwrap();
        assert_eq!(after.offsets, whole.offsets);
        assert_eq!(after.first_lines, whole.first_lines);
        assert_eq!(after.head, whole.head);
        assert_eq!(after.tail, whole.tail);

        // A file whose end was written over is not taken as added to.
        let mut text = fs::read(&path).unwrap();
        let at = before.len as usize - 5;
        text[at] = b'#';
        fs::write(&path, &text).unwrap();
        assert!(!before.only_added_to(&path, len));
    }

    #[test]
    fn a_small_file_that_grew_has_the_map_of_the_whole_file() {
        // Small chunks, so that the file gets many of them, and lines of
        // many lengths, some of them longer than a chunk.
        let line = |at: usize| format!("{at} {}\n", "x".repeat(at * 7 % 90));
        let (_dir, path) = file_with(b"");
        let maps = FileMaps::with_chunks_of(64);
        let stamp = maps.of(&path).unwrap().stamp();
        for at in 0..200 {
            // Every third line is added in two parts.
            let text = line(at);
            let (start, end) = text.split_at(text.len() / 2);
            append(&path, start.as_bytes());
            if at % 3 == 0 {
                maps.of(&path).unwrap();
            }
            append(&path, end.as_bytes());
            let grown = maps.of(&path).unwrap();
            let whole = FileMap::build(&path, 64).unwrap();
            assert_eq!(grown.stamp(), stamp);
            assert_eq!(grown.offsets, whole.offsets, "after line {at}");
            assert_eq!(grown.first_lines, whole.first_lines);
            assert_eq!(grown.lines(), whole.lines());
        }
    }

    #[test]
    fn a_chunk_that_grew_is_read_from_where_it_was_read_to() {
        let (_dir, path) = file_with(b"one\ntwo\nthr");
        let maps = FileMaps::default();
        let first = maps.of(&path).unwrap().read(&path, 0, None).unwrap();
        assert_eq!((first.start, first.end, first.tail), (0, 11, 8));
        append(&path, b"ee\nfour\n");
        let grown = maps.of(&path).unwrap();
        // The text starts at the line that had no line feed.
        let more = grown.read(&path, 0, Some(first.tail)).unwrap();
        assert_eq!(more.text, "three\nfour\n");
        assert_eq!((more.start, more.end, more.tail), (8, 19, 19));
        // Nothing was added since: nothing is read.
        assert_eq!(grown.read(&path, 0, Some(more.tail)).unwrap().text, "");
        // A byte outside the chunk is not used.
        let whole = grown.read(&path, 0, Some(99)).unwrap();
        assert_eq!(whole.text, "one\ntwo\nthree\nfour\n");
        assert_eq!(whole.start, 0);
    }

    #[test]
    fn a_search_of_a_file_that_grew_reads_only_what_was_added() {
        let line = "a line of a log that is searched\n";
        let start = line.repeat(1024 * 1024 / line.len());
        let (_dir, path) = file_with(start.as_bytes());
        // Chunks of 64 KiB, so that the file has many.
        let maps = FileMaps::with_chunks_of(64 * 1024);
        let map = maps.of(&path).unwrap();
        let stamp = map.stamp();
        assert_eq!(
            maps.find(&path, &map, "needle", false, 1).unwrap().total,
            0
        );

        let read_before = maps.bytes_read();
        let mut added = 0u64;
        let mut needles = 0u64;
        // A thousand additions. Every seventh has the text that is
        // searched for, and every fifth ends in the middle of a line.
        for at in 0..1000u64 {
            let mut text = format!("{at} added to the log");
            if at % 7 == 0 {
                text.push_str(" with a NEEDLE in it");
                needles += 1;
            }
            if at % 5 != 0 {
                text.push('\n');
            }
            append(&path, text.as_bytes());
            added += text.len() as u64;
            let map = maps.of(&path).unwrap();
            assert_eq!(map.stamp(), stamp);
            let found =
                maps.find(&path, &map, "needle", false, at + 2).unwrap();
            assert_eq!(found.total, needles, "after addition {at}");
        }
        // Each addition reads the remembered start and end of the file to
        // see that it was only added to, and reads the added bytes once to
        // map them and once to search them. A line that has no line feed
        // yet is searched again with the next addition.
        let read = maps.bytes_read() - read_before;
        let checks = 1000 * (HEAD_BYTES as u64 + TAIL_BYTES);
        assert!(
            read <= checks + 4 * added,
            "{read} bytes were read for {added} added bytes"
        );
        assert_eq!(maps.finds.lock().unwrap().len(), 1);

        // The same places as a search of the whole file finds.
        let map = maps.of(&path).unwrap();
        let grown = maps.find(&path, &map, "needle", false, 5000).unwrap();
        let whole = FileMap::build(&path, 64 * 1024)
            .unwrap()
            .find(&path, "needle", false, || false)
            .unwrap();
        assert_eq!(grown.total, whole.total);
        assert_eq!(grown.chunks, whole.chunks);
        assert!(grown.ticks.len() <= FIND_TICKS as usize);
        let lines: Vec<u64> = grown.ticks.iter().map(|t| t.line).collect();
        assert!(lines.windows(2).all(|pair| pair[0] < pair[1]));
    }

    #[test]
    fn following_a_file_tells_an_addition_from_any_other_change() {
        let (_dir, path) = file_with(b"one\ntwo\n");
        let maps = FileMaps::default();
        let stamp = maps.of(&path).unwrap().stamp();
        assert!(matches!(maps.follow(&path, &stamp), Ok(Followed::Same)));
        assert!(matches!(maps.follow(&path, "0"), Ok(Followed::Unknown)));

        append(&path, b"three\n");
        let Ok(Followed::Grew(longer)) = maps.follow(&path, &stamp) else {
            panic!("a file that was added to has grown");
        };
        assert_eq!((longer.lines(), longer.stamp()), (3, stamp.clone()));
        assert!(matches!(maps.follow(&path, &stamp), Ok(Followed::Same)));

        // A file that was written over is not read again, however often
        // it is asked about, and the map of its old state is kept.
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(&path, b"ONE\ntwo\nthree\nfour\n").unwrap();
        let read = maps.bytes_read();
        for _ in 0..100 {
            assert!(matches!(
                maps.follow(&path, &stamp),
                Ok(Followed::Rewritten)
            ));
        }
        assert!(maps.bytes_read() - read <= 100 * HEAD_BYTES as u64);
        assert_eq!(maps.kept_with(&path, &stamp).unwrap().lines(), 3);

        fs::remove_file(&path).unwrap();
        assert!(matches!(maps.follow(&path, &stamp), Ok(Followed::Gone)));
    }

    #[test]
    fn the_map_of_the_pinned_file_is_not_dropped_for_other_files() {
        let dir = tempfile::tempdir().unwrap();
        let file = |name: &str| {
            let path = dir.path().join(name);
            fs::write(&path, b"a line\n").unwrap();
            path
        };
        let maps = FileMaps::default();
        let (log, other) = (file("the.log"), file("other.txt"));
        let stamps = [&log, &other].map(|path| maps.of(path).unwrap().stamp());
        maps.pin(vec![log.clone()]);
        for at in 0..KEPT_MAPS + 2 {
            maps.of(&file(&format!("{at}.txt"))).unwrap();
        }
        assert!(maps.kept_with(&log, &stamps[0]).is_some());
        assert!(maps.kept_with(&other, &stamps[1]).is_none());
    }

    #[test]
    fn a_search_counts_the_places_of_every_chunk() {
        // Chunks of two lines: "Go go\n" and "none\n", then "π😀 go GO\n"
        // and "x\n", then "go" without a line feed.
        let text = "Go go\nnone\nπ😀 go GO\nx\ngo";
        let (_dir, path) = file_with(text.as_bytes());
        let map = FileMap::build(&path, 16).unwrap();
        assert_eq!(map.first_lines(), &[0, 2, 4]);

        let any = map.find(&path, "go", false, || false).unwrap();
        assert_eq!(any.total, 5);
        assert_eq!(any.chunks, vec![(0, 2), (1, 2), (2, 1)]);
        assert!(!any.capped && !any.superseded);
        let exact = map.find(&path, "go", true, || false).unwrap();
        assert_eq!(exact.chunks, vec![(0, 1), (1, 1), (2, 1)]);
        // The query is text, not a pattern, and an empty one finds nothing.
        assert_eq!(map.find(&path, "g.", false, || false).unwrap().total, 0);
        assert_eq!(map.find(&path, "", false, || false).unwrap().total, 0);

        // The places of one chunk, with columns in UTF-16 code units.
        let of = |chunk| {
            map.find_in_chunk(&path, "go", false, chunk)
                .unwrap()
                .matches
        };
        assert_eq!(of(0), vec![span(1, 0, 2), span(1, 3, 5)]);
        assert_eq!(of(1), vec![span(3, 4, 6), span(3, 7, 9)]);
        assert_eq!(of(2), vec![span(5, 0, 2)]);
        assert!(of(7).is_empty());

        // A search that was replaced by a later one stops and holds nothing.
        let stopped = map.find(&path, "go", false, || true).unwrap();
        assert!(stopped.superseded && stopped.total == 0);
    }

    #[test]
    fn a_search_marks_the_parts_of_the_file_that_hold_a_place() {
        // 4000 lines, of which the lines 1, 2 and 3001 hold the word. The
        // lines 1 and 2 are in the same part of the file and share a mark.
        let text: String = (1..=4000)
            .map(|n| match n {
                1 | 2 | 3001 => "needle\n".to_string(),
                _ => format!("line {n}\n"),
            })
            .collect();
        let (_dir, path) = file_with(text.as_bytes());
        let map = FileMap::build(&path, 4096).unwrap();
        let found = map.find(&path, "needle", true, || false).unwrap();
        assert_eq!(found.total, 3);
        assert_eq!(
            found.ticks,
            vec![
                FindTick { line: 1, index: 0 },
                FindTick {
                    line: 3001,
                    index: 2
                }
            ]
        );
    }

    #[test]
    fn a_chunk_counts_at_most_its_limit_of_places() {
        let text = "aa\n".repeat(FIND_CHUNK_LIMIT);
        let (_dir, path) = file_with(text.as_bytes());
        let map = FileMap::build(&path, CHUNK_BYTES).unwrap();
        let found = map.find(&path, "a", false, || false).unwrap();
        assert_eq!(found.total, FIND_CHUNK_LIMIT as u64);
        assert!(found.capped);
        let places = map.find_in_chunk(&path, "a", false, 0).unwrap();
        assert_eq!(places.matches.len(), FIND_CHUNK_LIMIT);
    }

    #[test]
    fn the_result_of_a_search_is_kept_until_the_file_changes() {
        let (_dir, path) = file_with(b"one two\ntwo three\n");
        let maps = FileMaps::default();
        let map = maps.of(&path).unwrap();
        let first = maps.find(&path, &map, "two", false, 1).unwrap();
        assert_eq!(first.total, 2);
        // The same search is answered with the kept result, and another
        // search has a result of its own beside it.
        let again = maps.find(&path, &map, "two", false, 2).unwrap();
        assert!(Arc::ptr_eq(&first, &again));
        let other = maps.find(&path, &map, "three", false, 3).unwrap();
        assert_eq!(other.total, 1);
        let exact = maps.find(&path, &map, "two", true, 4).unwrap();
        assert!(!Arc::ptr_eq(&first, &exact));
        assert_eq!(maps.finds.lock().unwrap().len(), 3);

        fs::write(&path, b"one two\n").unwrap();
        let changed = maps.of(&path).unwrap();
        assert!(maps.finds.lock().unwrap().is_empty());
        let now = maps.find(&path, &changed, "two", false, 5).unwrap();
        assert_eq!(now.total, 1);
    }

    #[test]
    fn a_search_stops_when_a_later_one_was_started() {
        let (_dir, path) = file_with(b"one two\n");
        let maps = FileMaps::default();
        let map = maps.of(&path).unwrap();
        maps.find(&path, &map, "one", false, 9).unwrap();
        // A search with a smaller number than the last one stops, and its
        // result is not kept.
        let late = maps.find(&path, &map, "two", false, 8).unwrap();
        assert!(late.superseded);
        assert_eq!(maps.finds.lock().unwrap().len(), 1);
    }

    #[test]
    fn bookmarks_follow_their_text_to_the_nearest_line() {
        let (_dir, path) = file_with(b"zero\nfn a()\nx\nfn b()\nx\nend\n");
        // Chunks of about two lines, so the text is looked for in several.
        let map = FileMap::build(&path, 12).unwrap();
        assert!(map.first_lines().len() >= 3);
        // On its text: it stays.
        let same = [mark(2, "fn a()")];
        assert_eq!(map.anchor(&path, &same).unwrap(), same);
        // Its text moved: it follows to the nearest line, the upper of two.
        assert_eq!(
            map.anchor(&path, &[mark(1, "fn b()")]).unwrap(),
            vec![mark(4, "fn b()")]
        );
        assert_eq!(
            map.anchor(&path, &[mark(4, "x")]).unwrap(),
            vec![mark(3, "x")]
        );
        // Its text is gone, or it is past the end: it takes what is there.
        assert_eq!(
            map.anchor(&path, &[mark(2, "gone"), mark(40, "also gone")])
                .unwrap(),
            vec![mark(2, "fn a()"), mark(6, "end")]
        );
        // Two that come to the same line become one.
        assert_eq!(
            map.anchor(&path, &[mark(1, "end"), mark(6, "end")])
                .unwrap(),
            vec![mark(6, "end")]
        );
    }
}
