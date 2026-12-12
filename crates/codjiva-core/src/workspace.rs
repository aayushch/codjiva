//! A workspace: the folder of code the user opened.
//!
//! This module only reads the folder. It lists directories one level at a time
//! so that very large repositories open instantly, follows the repository's
//! ignore rules, and describes single files for the editor area. Paths that
//! cross the app boundary are always relative to the workspace root and use `/`
//! as the separator on every platform.
//!
//! A workspace also owns the index that code navigation looks definitions up
//! in (see the `codjiva-nav` crate). The index is brought up to date each time
//! the files of the workspace have been listed.

use crate::edit::stamp_of;
use crate::error::{AppError, Result};
use crate::lang;
use crate::lines::{
    ChunkMatches, FileChunk, FileMap, FileMaps, FindSummary, Followed,
    LinesInfo,
};
use crate::logs::LogState;
use crate::names::DOT_DIR;
use crate::settings::Bookmark;
use crate::syntax::Syntax;
use crate::table::TableState;
use crate::watch::Changes;
use ignore::WalkBuilder;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::ffi::OsString;
use std::fs;
use std::hash::Hash;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::SystemTime;

/// Files larger than this are described by size only: they are not hashed and
/// their lines are not counted when the user merely selects them.
const DESCRIBE_LIMIT_BYTES: u64 = 20 * 1024 * 1024;

/// `Workspace::read_text` gives at most this much of a file. The source view
/// shows a larger file in chunks instead (see `lines.rs`).
pub const VIEW_LIMIT_BYTES: usize = 2 * 1024 * 1024;

/// The quick-open index stops after this many files, so a pathological folder
/// cannot exhaust memory.
const INDEX_LIMIT_FILES: usize = 300_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EntryKind {
    File,
    Dir,
}

/// One row of the file tree.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeEntry {
    pub name: String,
    pub rel_path: String,
    pub kind: EntryKind,
    /// The language label for files whose name reveals it.
    pub lang: Option<String>,
    pub size: Option<u64>,
    /// True for a file or folder that an ignore file such as `.gitignore`
    /// leaves out. The tree lists such an entry only when it was asked to
    /// list ignored entries too.
    pub ignored: bool,
}

/// What the editor area shows about a selected file before any artifact exists.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileInfo {
    pub rel_path: String,
    pub name: String,
    pub lang: Option<String>,
    /// The language id the source viewer's highlighter uses, or empty for plain
    /// text.
    pub highlighter: String,
    pub bytes: u64,
    /// `None` for binary files and for files above the describe limit.
    pub lines: Option<u64>,
    /// `sha256:<hex>` of the file's bytes, or `None` above the describe limit.
    pub hash: Option<String>,
    pub binary: bool,
}

/// The text of a file as one piece: for the source view, for a preview, for
/// an excerpt and for the text that is given to an agent.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileContent {
    pub rel_path: String,
    pub text: String,
    /// True when the file is longer than [`VIEW_LIMIT_BYTES`] and `text` holds
    /// only its beginning.
    pub truncated: bool,
    pub highlighter: String,
    /// The stamp of the bytes of the file (see `edit.rs`), which a save of
    /// this text hands back. `None` when `text` is not exactly the content
    /// of the file: when the file was cut (`truncated`), and when it has
    /// bytes that are not valid UTF-8, which `text` holds replaced. Such a
    /// text cannot be written back, so the interface does not let the user
    /// change it.
    pub stamp: Option<String>,
}

/// The greatest size of an image file that the viewer shows, in bytes.
pub const IMAGE_LIMIT_BYTES: usize = 20 * 1024 * 1024;

/// An image file for the viewer.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageContent {
    pub rel_path: String,
    /// The image as a `data:` URL, which holds its media type and its bytes
    /// in base64. The interface gives it to an `<img>` element.
    pub data_url: String,
    /// The size of the file in bytes.
    pub bytes: u64,
}

/// The media type of an image file, told by the ending of its name. Returns
/// `None` for a name that does not end like an image the viewer shows.
pub fn image_type(rel: &str) -> Option<&'static str> {
    let ending = rel.rsplit_once('.')?.1.to_ascii_lowercase();
    Some(match ending.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "svg" => "image/svg+xml",
        _ => return None,
    })
}

/// One result of a quick-open search.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileHit {
    pub rel_path: String,
    pub name: String,
}

/// The list of every file in the workspace that the ignore rules do not hide.
/// It is filled by a background thread, so searches work while it is still
/// growing.
#[derive(Default)]
struct FileIndex {
    files: RwLock<Vec<String>>,
    complete: AtomicBool,
    walk: Mutex<Walk>,
}

/// Whether the files of the workspace are being listed (`start_indexing`).
#[derive(Default)]
struct Walk {
    /// True while a thread is listing the files. A second thread is not
    /// started beside it.
    running: bool,
    /// True when `start_indexing` was called while `running` was true. The
    /// thread then lists the files once more when it is done, because a
    /// file may have been added to a folder it had already read.
    again: bool,
}

/// The size of a file in bytes and the time of its last change, as the file
/// system reports them.
pub(crate) type FileStamp = (u64, SystemTime);

/// The [`FileStamp`] of the file at `path`. `None` for a path that is not a
/// file, and where the file system does not report the time of the last
/// change.
pub(crate) fn file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    Some((meta.len(), meta.modified().ok()?))
}

/// Answers that were worked out from the content of files, kept in memory so
/// that a file is not read again while it has not changed.
///
/// Each answer is kept with the [`FileStamp`] its file had when the answer
/// was worked out. A file with the same size and the same time of last
/// change is taken to have the same content. The one case this gets wrong is
/// a file that is written again with the same size inside one step of the
/// file system's clock.
pub(crate) struct Kept<K, V> {
    answers: Mutex<HashMap<K, (FileStamp, V)>>,
}

impl<K, V> Default for Kept<K, V> {
    fn default() -> Self {
        Kept {
            answers: Mutex::new(HashMap::new()),
        }
    }
}

impl<K: Hash + Eq + Clone, V: Clone> Kept<K, V> {
    /// The answer for `key`, which is worked out from the file at `path`.
    ///   - When an answer is kept and the file still has the stamp it had
    ///     then, the kept answer is returned and `work` is not called.
    ///   - Otherwise `work` reads the file and works the answer out. The
    ///     answer is kept when the file had the same stamp before and after
    ///     `work` ran, so an answer for a file that changed while it was
    ///     being read is not kept.
    ///   - For a path that is not a file, `work` is called and nothing is
    ///     kept.
    pub(crate) fn get(
        &self,
        key: &K,
        path: &Path,
        work: impl FnOnce() -> Option<V>,
    ) -> Option<V> {
        self.get_stamped(key, path, work).0
    }

    /// The answer `get` gives, and with it the stamp the answer is kept
    /// under. The stamp is `None` when the answer is not kept.
    pub(crate) fn get_stamped(
        &self,
        key: &K,
        path: &Path,
        work: impl FnOnce() -> Option<V>,
    ) -> (Option<V>, Option<FileStamp>) {
        let answers = || self.answers.lock().expect("the lock is not poisoned");
        let Some(before) = file_stamp(path) else {
            answers().remove(key);
            return (work(), None);
        };
        if let Some((stamp, answer)) = answers().get(key) {
            if *stamp == before {
                return (Some(answer.clone()), Some(before));
            }
        }
        let answer = work();
        match (&answer, file_stamp(path) == Some(before)) {
            (Some(kept), true) => {
                answers().insert(key.clone(), (before, kept.clone()));
                (answer, Some(before))
            }
            _ => {
                answers().remove(key);
                (answer, None)
            }
        }
    }
}

/// The files whose content changed on disk and that the navigation index has
/// not read again yet (see `Workspace::files_changed`).
#[derive(Default)]
struct ChangedFiles {
    paths: BTreeSet<String>,
    /// True while a thread is bringing the navigation index up to date
    /// with `paths`. A second thread is not started beside it.
    running: bool,
}

pub struct Workspace {
    root: PathBuf,
    name: String,
    index: Arc<FileIndex>,
    /// What every code file of the workspace defines, for code navigation.
    nav: Arc<codjiva_nav::Index>,
    /// Where the chunks start in the large files the source view shows,
    /// and the results of the searches made in them (see `lines.rs`).
    file_maps: FileMaps,
    /// The files the user told the app to treat as logs, by their path
    /// inside the workspace (see `set_log_files`).
    log_files: RwLock<BTreeSet<String>>,
    /// What `paint_chunk` found out last about the lines that go on from
    /// one chunk into the next (see `Carried`).
    carried: Mutex<Carried>,
    /// What the log view keeps for the file on screen (see `logs.rs`).
    pub(crate) logs: LogState,
    /// The table of the log view that was opened last (see `table.rs`).
    pub(crate) table: TableState,
    /// What the info panel of the log view keeps for the file on screen
    /// (see `log_info.rs`).
    pub(crate) info: crate::log_info::InfoState,
    /// The watches of the log files of this workspace (see
    /// `log_watch.rs`).
    pub(crate) watches: crate::log_watch::Watches,
    /// The content hash of each file `hash_file_kept` was asked for, by the
    /// file's path inside the workspace.
    hashes: Kept<String, String>,
    /// How many files `hash_file_kept` has read.
    hashed: AtomicU64,
    /// Where each scope `scope::locate_kept` was asked for is in its file.
    pub(crate) located: Kept<crate::scope::Scope, crate::scope::Located>,
    /// See [`ChangedFiles`].
    changed: Arc<Mutex<ChangedFiles>>,
    /// Every artifact of the workspace by its id, once `artifacts::list`
    /// has read them from disk (see `artifacts.rs`).
    pub(crate) catalog: Arc<Mutex<Option<Catalog>>>,
    /// Held while `.codjiva/index.json` is made from `catalog` and written,
    /// so that of two writers the one that writes last has also read the
    /// artifacts last.
    pub(crate) index_file: Arc<Mutex<()>>,
    /// See [`IndexWrite`].
    pub(crate) index_write: Arc<Mutex<IndexWrite>>,
    /// Whether git ignores a path, for each path a change was reported for
    /// (see `git_status::has_unignored`).
    pub(crate) git_ignored: Mutex<HashMap<String, bool>>,
}

/// Whether `.codjiva/index.json` is being written on a background thread
/// (see `artifacts::write_index_later`).
#[derive(Default)]
pub(crate) struct IndexWrite {
    /// True while a thread is writing the file. A second thread is not
    /// started beside it.
    pub(crate) running: bool,
    /// True when the file was asked to be written while `running` was
    /// true. The thread then writes it once more when it is done.
    pub(crate) again: bool,
}

/// See `Workspace::catalog`.
pub(crate) type Catalog =
    std::collections::BTreeMap<String, crate::artifacts::ArtifactSummary>;

/// For one file and one syntax with `start`: the rule whose style the
/// first lines of a chunk have while they do not match `start`. Those
/// lines belong to an entry of the log that started in a chunk before.
///
/// The answer for a chunk depends only on the chunks in front of it, so
/// it stays right while the file is only added to. It is kept, so that a
/// chunk is not read once more for every chunk after it.
#[derive(Default)]
struct Carried {
    /// The file, its stamp and the version of the syntax that `into` is
    /// for.
    of: Option<(PathBuf, String, String)>,
    /// The number of the rule, counted from 1, or 0 for none, by the
    /// number of the chunk.
    into: HashMap<u64, u16>,
}

/// What the rules of a syntax match in a chunk of a file, for the source
/// view (`Workspace::paint_chunk`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaintedChunk {
    /// See `LinesInfo::stamp`.
    pub stamp: String,
    /// The version of the syntax (`Syntax::version`).
    pub version: String,
    /// The number of the chunk, counted from 0.
    pub chunk: u64,
    /// The byte of the file at which the painted lines start, as in
    /// `FileChunk::start`.
    pub start: u64,
    /// The byte from which this chunk is asked for when the file has
    /// grown, as in `FileChunk::tail`.
    pub tail: u64,
    /// How many of the painted lines end with a line feed.
    pub complete: u64,
    /// See `syntax::Painted`.
    pub lines: Vec<u16>,
    pub spans: Vec<(u32, u32, u32, u16)>,
}

/// What the source view learns when it asks what happened to a log file it
/// shows (`Workspace::follow_lines`).
///   - `state` is one of `same`, `grew`, `rewritten`, `gone` and `unknown`
///     (see `lines::Followed`).
///   - `info` is what `open_lines` would answer for the file now. It is
///     set only when `state` is `grew`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FollowedLines {
    pub state: &'static str,
    pub info: Option<LinesInfo>,
}

impl Drop for Workspace {
    /// A workspace that is closed while its navigation index is still being
    /// filled stops that work.
    fn drop(&mut self) {
        self.nav.close();
    }
}

/// Converts a path inside the workspace to the `/`-separated form used across
/// the app boundary.
pub fn to_rel_string(rel: &Path) -> String {
    rel.components()
        .filter_map(|c| match c {
            Component::Normal(part) => {
                Some(part.to_string_lossy().into_owned())
            }
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// Hashes bytes the way manifests record source files: `sha256:` followed by
/// lower-case hex.
pub fn hash_bytes(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(7 + digest.len() * 2);
    out.push_str("sha256:");
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// Returns true when the bytes look like something other than text. A NUL byte
/// in the first 8 KB is the test version-control tools use, and it is right for
/// source code.
fn looks_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(8192).any(|b| *b == 0)
}

/// A walker that applies the rules the tree and the index share: ignore files
/// are honoured, dot-files are shown, and the version-control folder and
/// Codjiva's own folder are left out.
pub(crate) fn walker(dir: &Path) -> WalkBuilder {
    let mut builder = WalkBuilder::new(dir);
    builder
        .hidden(false)
        .parents(true)
        .git_ignore(true)
        .git_exclude(true)
        .git_global(true)
        .require_git(false)
        .filter_entry(|entry| {
            let name = entry.file_name();
            name != ".git" && name != DOT_DIR
        });
    builder
}

/// A walker that also visits what the ignore files leave out. It still leaves
/// out the version-control folder and Codjiva's own folder.
fn walker_of_everything(dir: &Path) -> WalkBuilder {
    let mut builder = WalkBuilder::new(dir);
    builder.standard_filters(false).filter_entry(|entry| {
        let name = entry.file_name();
        name != ".git" && name != DOT_DIR
    });
    builder
}

impl Workspace {
    /// Opens the folder at `path`. Fails when it does not exist or is not a
    /// folder.
    pub fn open(path: &Path) -> Result<Workspace> {
        let root = fs::canonicalize(path)
            .map_err(|e| AppError::io("open that folder", e))?;
        if !root.is_dir() {
            return Err(AppError::new(
                "not_a_folder",
                "That path is a file. Open the folder that contains your code.",
            ));
        }
        let name = root
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| root.to_string_lossy().into_owned());
        Ok(Workspace {
            nav: codjiva_nav::Index::new(&root),
            watches: crate::log_watch::Watches::load(&root),
            root,
            name,
            index: Arc::new(FileIndex::default()),
            file_maps: FileMaps::default(),
            log_files: RwLock::new(BTreeSet::new()),
            carried: Mutex::new(Carried::default()),
            logs: LogState::default(),
            table: TableState::default(),
            info: Default::default(),
            hashes: Kept::default(),
            hashed: AtomicU64::new(0),
            located: Kept::default(),
            changed: Arc::default(),
            catalog: Arc::default(),
            index_file: Arc::default(),
            index_write: Arc::default(),
            git_ignored: Mutex::new(HashMap::new()),
        })
    }

    /// `open`, with maps of large files whose chunks hold at most
    /// `chunk_bytes` bytes, so that a test file of a few lines has several
    /// chunks.
    #[cfg(test)]
    pub(crate) fn open_with_chunks(
        path: &Path,
        chunk_bytes: u64,
    ) -> Result<Workspace> {
        let mut workspace = Workspace::open(path)?;
        workspace.file_maps = FileMaps::with_chunks_of(chunk_bytes);
        Ok(workspace)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    /// The index code navigation looks definitions up in.
    pub fn nav(&self) -> &Arc<codjiva_nav::Index> {
        &self.nav
    }

    /// The folder that holds everything Codjiva generates for this workspace.
    pub fn dot_dir(&self) -> PathBuf {
        self.root.join(DOT_DIR)
    }

    /// Turns a workspace-relative path into an absolute one, refusing any path
    /// that would leave the workspace. A path may not be absolute or contain
    /// `..`, and if it exists and goes through a symbolic link, the link's
    /// target must also be inside the workspace.
    pub fn resolve(&self, rel: &str) -> Result<PathBuf> {
        let outside = || {
            AppError::new(
                "outside_workspace",
                "That path is outside the open folder.",
            )
        };
        let full = self.joined(rel).ok_or_else(outside)?;
        if let Ok(real) = fs::canonicalize(&full) {
            if !real.starts_with(&self.root) {
                return Err(outside());
            }
        }
        Ok(full)
    }

    /// A workspace-relative path as an absolute one, or `None` for a path
    /// that is absolute or contains `..`. Symbolic links are not followed
    /// here, so the file behind the path may be outside the workspace.
    /// `resolve` checks that as well, and is what a file is read through.
    pub(crate) fn joined(&self, rel: &str) -> Option<PathBuf> {
        let rel_path = Path::new(rel);
        rel_path
            .components()
            .all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
            .then(|| self.root.join(rel_path))
    }

    /// The workspace-relative form of an absolute path, or `None` when it is
    /// not inside.
    pub fn relative(&self, absolute: &Path) -> Option<String> {
        absolute.strip_prefix(&self.root).ok().map(to_rel_string)
    }

    /// True when the folder `rel_dir` is itself left out by an ignore file, or
    /// is somewhere inside a folder that is. The workspace root never is.
    ///
    /// It walks from the root towards the folder with the walker that honours
    /// the ignore files, and enters only the folders on the way. The folder is
    /// left out when that walk does not arrive at it.
    fn is_ignored_dir(&self, rel_dir: &str) -> bool {
        if rel_dir.is_empty() {
            return false;
        }
        let target = self.root.join(rel_dir);
        let on_the_way = target.clone();
        let mut builder = walker(&self.root);
        builder.filter_entry(move |entry| {
            let name = entry.file_name();
            name != ".git"
                && name != DOT_DIR
                && on_the_way.starts_with(entry.path())
        });
        !builder.build().flatten().any(|item| item.path() == target)
    }

    /// Lists one directory: folders first, then files, each group in name order
    /// ignoring case. `rel_dir` is `""` for the workspace root.
    ///
    /// With `show_ignored` false, the list leaves out what the ignore files
    /// leave out. With `show_ignored` true, the list holds those entries too,
    /// each with `ignored` set.
    pub fn children(
        &self,
        rel_dir: &str,
        show_ignored: bool,
    ) -> Result<Vec<TreeEntry>> {
        let dir = self.resolve(rel_dir)?;
        if !dir.is_dir() {
            return Err(AppError::new(
                "not_found",
                "That folder no longer exists.",
            ));
        }
        // The names in this folder that the ignore files do not leave out.
        // `None` means that no entry is marked as ignored: the list was asked
        // to leave ignored entries out, so it holds none.
        let kept: Option<HashSet<OsString>> = show_ignored.then(|| {
            // Inside an ignored folder everything is ignored, whatever the
            // rules say about the single names.
            if self.is_ignored_dir(rel_dir) {
                return HashSet::new();
            }
            walker(&dir)
                .max_depth(Some(1))
                .build()
                .flatten()
                .filter(|item| item.depth() > 0)
                .map(|item| item.file_name().to_os_string())
                .collect()
        });
        let mut listing = if show_ignored {
            walker_of_everything(&dir)
        } else {
            walker(&dir)
        };
        let mut entries = Vec::new();
        for item in listing.max_depth(Some(1)).build().flatten() {
            if item.depth() == 0 {
                continue;
            }
            let path = item.path();
            let Some(rel) = self.relative(path) else {
                continue;
            };
            let name = item.file_name().to_string_lossy().into_owned();
            let is_dir =
                item.file_type().is_some_and(|t| t.is_dir()) || path.is_dir();
            entries.push(TreeEntry {
                lang: if is_dir {
                    None
                } else {
                    lang::of_file_name(&name).map(|l| l.label.to_string())
                },
                size: if is_dir {
                    None
                } else {
                    item.metadata().ok().map(|m| m.len())
                },
                kind: if is_dir {
                    EntryKind::Dir
                } else {
                    EntryKind::File
                },
                ignored: kept
                    .as_ref()
                    .is_some_and(|kept| !kept.contains(item.file_name())),
                rel_path: rel,
                name,
            });
        }
        entries.sort_by(|a, b| {
            (a.kind == EntryKind::File, a.name.to_lowercase())
                .cmp(&(b.kind == EntryKind::File, b.name.to_lowercase()))
        });
        Ok(entries)
    }

    /// Describes one file: its language, size, line count and content hash.
    pub fn file_info(&self, rel: &str) -> Result<FileInfo> {
        let path = self.resolve(rel)?;
        let meta = fs::metadata(&path)
            .map_err(|e| AppError::io("read that file", e))?;
        if meta.is_dir() {
            return Err(AppError::new("not_a_file", "That path is a folder."));
        }
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let language = lang::of_file_name(&name);
        let mut info = FileInfo {
            rel_path: rel.to_string(),
            lang: language.map(|l| l.label.to_string()),
            highlighter: language
                .map(|l| l.highlighter.to_string())
                .unwrap_or_default(),
            bytes: meta.len(),
            lines: None,
            hash: None,
            binary: false,
            name,
        };
        if meta.len() <= DESCRIBE_LIMIT_BYTES {
            let bytes = fs::read(&path)
                .map_err(|e| AppError::io("read that file", e))?;
            info.binary = looks_binary(&bytes);
            info.hash = Some(hash_bytes(&bytes));
            if !info.binary {
                let newlines =
                    bytes.iter().filter(|b| **b == b'\n').count() as u64;
                // A last line without a trailing newline still counts as a
                // line.
                info.lines = Some(
                    newlines
                        + u64::from(bytes.last().is_some_and(|b| *b != b'\n')),
                );
            }
        }
        Ok(info)
    }

    /// The content hash of a file, or `None` when it cannot be read. Staleness
    /// compares this with the hash recorded when an artifact was made.
    pub fn hash_file(&self, rel: &str) -> Option<String> {
        let path = self.resolve(rel).ok()?;
        fs::read(path).ok().map(|bytes| hash_bytes(&bytes))
    }

    /// The content hash of a file, as `hash_file` gives it, for the check
    /// whether an artifact is stale. That check asks for the hash of every
    /// source file of every artifact each time the artifacts are listed.
    ///
    /// The file is read the first time its hash is asked for. A later call
    /// reads it again only when its size or the time of its last change is
    /// different (see [`Kept`]). Any other call costs one look at the
    /// file's size and time.
    pub fn hash_file_kept(&self, rel: &str) -> Option<String> {
        self.hash_and_size_kept(rel).map(|(hash, _)| hash)
    }

    /// The hash `hash_file_kept` gives, and with it the size in bytes of
    /// the content that has this hash. The size is `None` when the file
    /// changed while it was being read, because the size of what was read
    /// is then not known.
    pub fn hash_and_size_kept(
        &self,
        rel: &str,
    ) -> Option<(String, Option<u64>)> {
        // The size and the time are looked at through `joined`, which
        // follows no links. The file is read through `resolve`.
        let path = self.joined(rel)?;
        let (hash, stamp) =
            self.hashes.get_stamped(&rel.to_string(), &path, || {
                let path = self.resolve(rel).ok()?;
                self.hashed.fetch_add(1, Ordering::Relaxed);
                fs::read(path).ok().map(|bytes| hash_bytes(&bytes))
            });
        Some((hash?, stamp.map(|(bytes, _)| bytes)))
    }

    /// The size of a file in bytes, or `None` for a path that is not a
    /// file. The file is not read.
    pub fn file_size(&self, rel: &str) -> Option<u64> {
        file_stamp(&self.joined(rel)?).map(|(bytes, _)| bytes)
    }

    /// How many files `hash_file_kept` has read since the workspace was
    /// opened. A test compares two readings to see that listing the
    /// artifacts again did not read the source files again.
    pub fn files_hashed(&self) -> u64 {
        self.hashed.load(Ordering::Relaxed)
    }

    /// Reads an image file for the viewer. Fails for a file whose name does
    /// not end like an image (see [`image_type`]) and for a file larger
    /// than [`IMAGE_LIMIT_BYTES`].
    pub fn read_image(&self, rel: &str) -> Result<ImageContent> {
        use base64::Engine;
        let Some(media_type) = image_type(rel) else {
            return Err(AppError::new(
                "not_an_image",
                "This file is not an image the viewer can show.",
            ));
        };
        let path = self.resolve(rel)?;
        let bytes =
            fs::read(&path).map_err(|e| AppError::io("read that file", e))?;
        if bytes.len() > IMAGE_LIMIT_BYTES {
            return Err(AppError::new(
                "image_too_large",
                "This image is larger than 20 MB, so it is not shown.",
            ));
        }
        let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
        Ok(ImageContent {
            rel_path: rel.to_string(),
            data_url: format!("data:{media_type};base64,{encoded}"),
            bytes: bytes.len() as u64,
        })
    }

    /// Reads a file as one text (see [`FileContent`]). Bytes that are not
    /// valid UTF-8 are replaced, and a file longer than [`VIEW_LIMIT_BYTES`]
    /// is cut at a line break.
    pub fn read_text(&self, rel: &str) -> Result<FileContent> {
        let path = self.resolve(rel)?;
        // One byte more than the limit is enough to see that the file is
        // longer, so no more of a very large file is read.
        let mut bytes = Vec::new();
        fs::File::open(&path)
            .and_then(|file| {
                file.take(VIEW_LIMIT_BYTES as u64 + 1)
                    .read_to_end(&mut bytes)
            })
            .map_err(|e| AppError::io("read that file", e))?;
        if looks_binary(&bytes) {
            return Err(AppError::new(
                "binary_file",
                "This file is not text, so there is no source to show.",
            ));
        }
        let truncated = bytes.len() > VIEW_LIMIT_BYTES;
        let shown = if truncated {
            let cut = bytes[..VIEW_LIMIT_BYTES]
                .iter()
                .rposition(|b| *b == b'\n')
                .map_or(VIEW_LIMIT_BYTES, |i| i + 1);
            &bytes[..cut]
        } else {
            &bytes[..]
        };
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        // The text is borrowed from the bytes exactly when no byte had to
        // be replaced.
        let text = String::from_utf8_lossy(shown);
        let whole = !truncated && matches!(text, Cow::Borrowed(_));
        Ok(FileContent {
            rel_path: rel.to_string(),
            stamp: whole.then(|| stamp_of(&bytes)),
            text: text.into_owned(),
            truncated,
            highlighter: lang::of_file_name(&name)
                .map(|l| l.highlighter.to_string())
                .unwrap_or_default(),
        })
    }

    /// The whole text of a file as it is on disk, for copying it to the
    /// clipboard. The file may be of any size, and all of it is held in
    /// memory. Bytes that are not valid UTF-8 are replaced. Fails for a
    /// file that is not text.
    pub fn read_whole_text(&self, rel: &str) -> Result<String> {
        let path = self.resolve(rel)?;
        let bytes =
            fs::read(&path).map_err(|e| AppError::io("read that file", e))?;
        if looks_binary(&bytes) {
            return Err(AppError::new(
                "binary_file",
                "This file is not text, so there is no source to show.",
            ));
        }
        // Valid UTF-8 becomes the text without being copied.
        Ok(String::from_utf8(bytes).unwrap_or_else(|error| {
            String::from_utf8_lossy(error.as_bytes()).into_owned()
        }))
    }

    /// What the source view needs to know of a large file before it reads
    /// chunks of it: its language, its size, how many lines it has and
    /// where its chunks start (see `lines.rs`). Fails for a file that is
    /// not text.
    ///   - A file that is opened for the first time, and one that changed
    ///     other than by being added to, is read once from start to end
    ///     here to make its map.
    ///   - A file that was added to since the last time is read only from
    ///     where it ended then, and the answer has the same stamp.
    ///   - A file that has not changed is not read.
    pub fn open_lines(&self, rel: &str) -> Result<LinesInfo> {
        let path = self.resolve(rel)?;
        let map = self.file_maps.of(&path)?;
        Ok(Self::lines_info(rel, &path, &map))
    }

    /// What the source view needs to know of the file at `path`, whose
    /// path inside the workspace is `rel` and whose map is `map`.
    pub(crate) fn lines_info(
        rel: &str,
        path: &Path,
        map: &FileMap,
    ) -> LinesInfo {
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        LinesInfo {
            rel_path: rel.to_string(),
            highlighter: lang::of_file_name(&name)
                .map(|l| l.highlighter.to_string())
                .unwrap_or_default(),
            bytes: map.bytes(),
            lines: map.lines(),
            stamp: map.stamp(),
            chunks: map.first_lines().to_vec(),
            final_feed: map.final_feed(),
        }
    }

    /// The map of the file at `path` that the source view was given the
    /// stamp `stamp` for, or `None` when that map is not kept any more.
    /// The file is not looked at.
    pub(crate) fn kept_map(
        &self,
        path: &Path,
        stamp: &str,
    ) -> Option<Arc<FileMap>> {
        self.file_maps.kept_with(path, stamp)
    }

    /// Maps the file at `path` from its start (see `FileMaps::remap`).
    pub(crate) fn remap(&self, path: &Path) -> Result<Arc<FileMap>> {
        self.file_maps.remap(path)
    }

    /// Says what happened to a log file since the source view was told of
    /// it last. `stamp` is the stamp `open_lines` gave for the file.
    ///   - A file that was only added to is mapped from where its map
    ///     ended, and the answer has what `open_lines` would say now.
    ///   - A file that changed in any other way is not read. The answer
    ///     says `rewritten`, and the source view asks the user what to do.
    pub fn follow_lines(
        &self,
        rel: &str,
        stamp: &str,
    ) -> Result<FollowedLines> {
        let path = self.resolve(rel)?;
        let (state, info) = match self.file_maps.follow(&path, stamp)? {
            Followed::Same => ("same", None),
            Followed::Grew(map) => {
                ("grew", Some(Self::lines_info(rel, &path, &map)))
            }
            Followed::Rewritten => ("rewritten", None),
            Followed::Gone => ("gone", None),
            Followed::Unknown => ("unknown", None),
        };
        Ok(FollowedLines { state, info })
    }

    /// Makes `rel_paths` the files the user treats as logs. The interface
    /// calls this when a workspace is opened and whenever the user turns
    /// the log view of a file on or off.
    pub fn set_log_files(&self, rel_paths: Vec<String>) {
        *self
            .log_files
            .write()
            .expect("the log files lock is not poisoned") =
            rel_paths.into_iter().collect();
    }

    /// True when the user treats the file at `rel` as a log and the file
    /// is there. The app leaves the changes of such a file out of what the
    /// watcher of folders reports (see `ui/src-tauri/src/lib.rs`). A log
    /// file that was removed is not left out, so that the file tree learns
    /// of it.
    pub fn is_log_file(&self, rel: &str) -> bool {
        self.log_files
            .read()
            .expect("the log files lock is not poisoned")
            .contains(rel)
            && self.root.join(rel).is_file()
    }

    /// Names the log file the source view follows, or `None` when it
    /// follows none. The map of that file is kept however many other large
    /// files are opened after it (see `FileMaps::pin`).
    pub fn pin_lines(&self, rel: Option<&str>) -> Result<()> {
        let path = rel.map(|rel| self.resolve(rel)).transpose()?;
        self.file_maps.pin(path.as_deref());
        Ok(())
    }

    /// The map of the file at `path` for an answer to the source view.
    /// `stamp` is the stamp `open_lines` gave for the file.
    ///   - While a map with that stamp is kept here, it is returned,
    ///     without looking whether the file changed since. It is as long
    ///     as the file was when `open_lines` was called last.
    ///   - Otherwise the map of the file as it is now is returned, and the
    ///     answer made with it carries the stamp of that map.
    pub(crate) fn map_for(
        &self,
        path: &Path,
        stamp: &str,
    ) -> Result<Arc<FileMap>> {
        match self.file_maps.kept_with(path, stamp) {
            Some(map) => Ok(map),
            None => self.file_maps.of(path),
        }
    }

    /// The map of the file at `path` as the file is now (see
    /// `FileMaps::of`).
    pub(crate) fn map_now(&self, path: &Path) -> Result<Arc<FileMap>> {
        self.file_maps.of(path)
    }

    /// How many bytes were read from files through the maps of this
    /// workspace, for tests that check that nothing is read twice.
    #[cfg(test)]
    pub(crate) fn bytes_read_for_tests(&self) -> u64 {
        self.file_maps.bytes_read()
    }

    /// Chunk `chunk` of a large file, counted from 0, for the source view.
    /// `stamp` is the stamp `open_lines` gave for the file (see `map_for`).
    /// With `from`, the text starts at that byte of the file, for a chunk
    /// that has grown since the source view read it (see `FileMap::read`).
    pub fn read_chunk(
        &self,
        rel: &str,
        chunk: u64,
        stamp: &str,
        from: Option<u64>,
    ) -> Result<FileChunk> {
        let path = self.resolve(rel)?;
        self.map_for(&path, stamp)?.read(&path, chunk, from)
    }

    /// The rule whose style the first lines of chunk `chunk` have while
    /// they do not match the `start` of `syntax`: that of the last line in
    /// front of the chunk that matches `start`. 0 when there is none.
    ///
    /// The chunks in front of `chunk` are read from the nearest one
    /// backwards, until one holds a line that matches `start` or has a
    /// kept answer (see `Carried`).
    fn carried_into(
        &self,
        path: &Path,
        map: &FileMap,
        syntax: &Syntax,
        chunk: u64,
    ) -> Result<u16> {
        let of = (path.to_path_buf(), map.stamp(), syntax.version.clone());
        let mut carried = self.carried.lock().expect("the lock is whole");
        if carried.of.as_ref() != Some(&of) {
            carried.of = Some(of);
            carried.into.clear();
        }
        let mut at = chunk;
        let found = loop {
            if at == 0 {
                break 0;
            }
            if let Some(known) = carried.into.get(&at) {
                break *known;
            }
            let before = map.read(path, at - 1, None)?;
            if let Some(rule) =
                syntax.carried_from(before.text.as_bytes(), true)
            {
                break rule;
            }
            at -= 1;
        };
        for number in at.max(1)..=chunk {
            carried.into.insert(number, found);
        }
        Ok(found)
    }

    /// What the rules of `syntax` match in chunk `chunk` of a file, for
    /// the source view. `stamp` is the stamp `open_lines` gave for the
    /// file (see `map_for`).
    ///
    /// With `from`, only the lines from that byte of the file on are
    /// painted, for a chunk that has grown since it was painted. `from` is
    /// the `tail` of the earlier answer, and `carried` is the rule that
    /// answer gave for the last line in front of `from`.
    pub fn paint_chunk(
        &self,
        rel: &str,
        chunk: u64,
        stamp: &str,
        syntax: &Syntax,
        from: Option<u64>,
        carried: Option<u16>,
    ) -> Result<PaintedChunk> {
        let path = self.resolve(rel)?;
        let map = self.map_for(&path, stamp)?;
        let read = map.read(&path, chunk, from)?;
        // The core gives the whole chunk when it cannot give a part of it.
        let partly = from.is_some_and(|from| from == read.start);
        let carried = match carried {
            Some(carried) if partly => carried,
            _ if syntax.joins_lines() => {
                self.carried_into(&path, &map, syntax, chunk)?
            }
            _ => 0,
        };
        let painted = syntax.paint(read.text.as_bytes(), carried);
        let unfinished = !read.text.is_empty() && !read.text.ends_with('\n');
        Ok(PaintedChunk {
            stamp: read.stamp,
            version: syntax.version.clone(),
            chunk,
            start: read.start,
            tail: read.tail,
            complete: painted.lines.len() as u64 - u64::from(unfinished),
            lines: painted.lines,
            spans: painted.spans,
        })
    }

    /// How many places each chunk of a large file holds `query` at, for
    /// the search of the source view. The result is kept, so the same
    /// search of the unchanged file is answered without reading the file
    /// (see `FileMaps::find`).
    ///
    /// `ticket` is a number the interface counts up for each search it
    /// starts. A search stops when one with a greater number has been
    /// started, so that typing a word does not leave a search of a large
    /// file running for each letter.
    ///
    /// `stamp` is the stamp `open_lines` gave for the file (see `map_for`).
    /// The file is searched as far as `open_lines` mapped it last, so the
    /// chunks of the answer are chunks the source view knows.
    pub fn find_in_file(
        &self,
        rel: &str,
        query: &str,
        match_case: bool,
        ticket: u64,
        stamp: &str,
    ) -> Result<Arc<FindSummary>> {
        let path = self.resolve(rel)?;
        let map = self.map_for(&path, stamp)?;
        self.file_maps.find(&path, &map, query, match_case, ticket)
    }

    /// The places `query` stands at in chunk `chunk` of a large file. Only
    /// that chunk is read. `stamp` is the stamp the search of the whole
    /// file answered with (see `map_for`).
    pub fn find_in_chunk(
        &self,
        rel: &str,
        query: &str,
        match_case: bool,
        chunk: u64,
        stamp: &str,
    ) -> Result<ChunkMatches> {
        let path = self.resolve(rel)?;
        self.map_for(&path, stamp)?
            .find_in_chunk(&path, query, match_case, chunk)
    }

    /// The bookmarks `marks` of a large file, each put on the line that
    /// has its text now (see `FileMap::anchor`).
    pub fn anchor_bookmarks(
        &self,
        rel: &str,
        marks: &[Bookmark],
    ) -> Result<Vec<Bookmark>> {
        let path = self.resolve(rel)?;
        self.file_maps.of(&path)?.anchor(&path, marks)
    }

    /// Starts listing every file of the workspace on a background thread, for
    /// quick-open. Call it again after files were added or removed to refresh
    /// the list. A call while a listing is running starts no second thread:
    /// the running thread lists the files once more when it is done.
    ///
    /// When the listing is done, the same thread brings the navigation index
    /// up to date with it, which reads every code file that changed since the
    /// last time. `index_complete` does not wait for that.
    pub fn start_indexing(&self) {
        {
            let mut walk =
                self.index.walk.lock().expect("the lock is not poisoned");
            if walk.running {
                walk.again = true;
                return;
            }
            walk.running = true;
        }
        let index = Arc::clone(&self.index);
        let nav = Arc::clone(&self.nav);
        let root = self.root.clone();
        std::thread::spawn(move || {
            let listed = loop {
                let mut files = Vec::new();
                for item in walker(&root).build().flatten() {
                    if item.file_type().is_some_and(|t| t.is_file()) {
                        if let Ok(rel) = item.path().strip_prefix(&root) {
                            files.push(to_rel_string(rel));
                        }
                        if files.len() >= INDEX_LIMIT_FILES {
                            break;
                        }
                    }
                }
                files.sort_unstable();
                let listed = files.clone();
                *index
                    .files
                    .write()
                    .expect("the file index lock is not poisoned") = files;
                index.complete.store(true, Ordering::SeqCst);
                let mut walk =
                    index.walk.lock().expect("the lock is not poisoned");
                if !walk.again {
                    walk.running = false;
                    break listed;
                }
                walk.again = false;
            };
            nav.refresh(listed);
        });
    }

    /// Brings the list of files for quick-open and the navigation index up
    /// to date with one report of changes on disk from a
    /// [`DirWatcher`](crate::watch::DirWatcher).
    ///   - When `changes.entries_changed` is true, a file or folder was
    ///     added, removed or renamed. Every file of the workspace is listed
    ///     again (`start_indexing`), which also brings the navigation index
    ///     up to date. The same happens while the first listing has not
    ///     finished.
    ///   - Otherwise only the content of files changed. The list of files
    ///     stays as it is. A background thread has the navigation index
    ///     read again each changed file that is in the list.
    ///
    /// The call returns at once. The paths of reports that arrive while
    /// that background thread is busy are collected in one set, and the
    /// thread takes the whole set when it is free.
    pub fn files_changed(&self, changes: &Changes) {
        if changes.entries_changed || !self.index_complete() {
            self.start_indexing();
            return;
        }
        let listed: Vec<String> = {
            let files = self
                .index
                .files
                .read()
                .expect("the file index lock is not poisoned");
            changes
                .paths
                .iter()
                .filter(|path| files.binary_search(path).is_ok())
                .cloned()
                .collect()
        };
        if listed.is_empty() {
            return;
        }
        {
            let mut changed =
                self.changed.lock().expect("the lock is not poisoned");
            changed.paths.extend(listed);
            if changed.running {
                return;
            }
            changed.running = true;
        }
        let changed = Arc::clone(&self.changed);
        let nav = Arc::clone(&self.nav);
        std::thread::spawn(move || loop {
            let paths: Vec<String> = {
                let mut changed =
                    changed.lock().expect("the lock is not poisoned");
                if changed.paths.is_empty() {
                    changed.running = false;
                    break;
                }
                std::mem::take(&mut changed.paths).into_iter().collect()
            };
            nav.refresh_paths(&paths);
        });
    }

    /// Every file of the workspace as the last listing found it, as paths
    /// relative to the root. Empty until the first listing has finished.
    pub fn indexed_files(&self) -> Vec<String> {
        self.index
            .files
            .read()
            .expect("the file index lock is not poisoned")
            .clone()
    }

    /// True once the first full listing has finished.
    pub fn index_complete(&self) -> bool {
        self.index.complete.load(Ordering::SeqCst)
    }

    /// Finds files whose path contains the letters of `query` in order, best
    /// matches first. An empty query returns nothing.
    pub fn search_files(&self, query: &str, limit: usize) -> Vec<FileHit> {
        let needle: Vec<char> = query
            .chars()
            .filter(|c| !c.is_whitespace())
            .flat_map(char::to_lowercase)
            .collect();
        if needle.is_empty() {
            return Vec::new();
        }
        let files = self
            .index
            .files
            .read()
            .expect("the file index lock is not poisoned");
        let mut scored: Vec<(i64, &String)> = files
            .iter()
            .filter_map(|path| fuzzy_score(path, &needle).map(|s| (s, path)))
            .collect();
        scored.sort_by(|a, b| {
            b.0.cmp(&a.0)
                .then_with(|| a.1.len().cmp(&b.1.len()))
                .then_with(|| a.1.cmp(b.1))
        });
        scored
            .into_iter()
            .take(limit)
            .map(|(_, path)| FileHit {
                name: path.rsplit('/').next().unwrap_or(path).to_string(),
                rel_path: path.clone(),
            })
            .collect()
    }

    /// The paths of the files whose file name is one of `names`, in the order
    /// of the paths. Capital and small letters count as the same, because a
    /// header and its source file are sometimes spelled differently, such as
    /// `LogWriter.H` and `logwriter.cpp`.
    pub fn files_named(&self, names: &[String]) -> Vec<String> {
        let wanted: Vec<String> =
            names.iter().map(|name| name.to_lowercase()).collect();
        let files = self
            .index
            .files
            .read()
            .expect("the file index lock is not poisoned");
        let mut found: Vec<String> = files
            .iter()
            .filter(|path| {
                let name = path.rsplit('/').next().unwrap_or(path);
                wanted.contains(&name.to_lowercase())
            })
            .cloned()
            .collect();
        found.sort();
        found
    }
}

/// Scores how well `path` matches the lower-cased letters in `needle`, or
/// returns `None` when the letters do not all appear in order.
///
/// A higher score is a better match. Each matched letter scores 1, plus 3 when
/// it is inside the file name, plus 5 when it starts a word (after `/`, `_`,
/// `-`, `.`, or at a change from lower to upper case), plus 4 when it directly
/// follows the previous matched letter. Letters of the file extension never
/// count as starting a word, so `obw` prefers `OrderBatchWriter.cpp` to
/// `job.ws`. A path can contain the letters in several ways, and the score is
/// that of the best way, so `obw` finds the capitals of `OrderBatchWriter`
/// instead of the first `o`, `b` and `w` in the path.
fn fuzzy_score(path: &str, needle: &[char]) -> Option<i64> {
    let chars: Vec<char> = path.chars().collect();
    let lower: Vec<char> = chars
        .iter()
        .map(|c| c.to_lowercase().next().unwrap_or(*c))
        .collect();

    // A cheap test first: most paths do not contain the letters at all.
    let mut want = 0;
    for c in &lower {
        if want < needle.len() && *c == needle[want] {
            want += 1;
        }
    }
    if want < needle.len() {
        return None;
    }

    let name_start = chars.iter().rposition(|c| *c == '/').map_or(0, |i| i + 1);
    // Where the file extension begins: the last dot of the file name, unless
    // the name starts with it, as in `.gitignore`.
    let extension_start = chars
        .iter()
        .rposition(|c| *c == '.')
        .filter(|i| *i > name_start)
        .unwrap_or(chars.len());
    let gain = |i: usize| -> i64 {
        let word_start = i < extension_start
            && (i == 0
                || matches!(chars[i - 1], '/' | '_' | '-' | '.' | ' ')
                || (chars[i - 1].is_lowercase() && chars[i].is_uppercase()));
        1 + if i >= name_start { 3 } else { 0 } + if word_start { 5 } else { 0 }
    };

    // previous[j] is the best score of matching the letters so far with the
    // last one at position j, or None when that is impossible.
    let mut previous: Vec<Option<i64>> = lower
        .iter()
        .enumerate()
        .map(|(j, c)| (*c == needle[0]).then(|| gain(j)))
        .collect();
    for letter in &needle[1..] {
        let mut current: Vec<Option<i64>> = vec![None; lower.len()];
        // The best score among all earlier positions of the previous letter.
        let mut best_before: Option<i64> = None;
        for j in 0..lower.len() {
            if j > 0 {
                best_before = best_before.max(previous[j - 1]);
            }
            if lower[j] != *letter {
                continue;
            }
            let adjacent = if j > 0 {
                previous[j - 1].map(|s| s + 4)
            } else {
                None
            };
            if let Some(base) = best_before.max(adjacent) {
                current[j] = Some(base + gain(j));
            }
        }
        previous = current;
    }
    previous.into_iter().flatten().max()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    fn workspace_with(
        files: &[(&str, &str)],
    ) -> (tempfile::TempDir, Workspace) {
        let dir = tempfile::tempdir().unwrap();
        for (rel, text) in files {
            let path = dir.path().join(rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }
        let ws = Workspace::open(dir.path()).unwrap();
        (dir, ws)
    }

    #[test]
    fn the_tree_lists_ignored_entries_only_when_asked_and_marks_them() {
        let (_dir, ws) = workspace_with(&[
            (".gitignore", "build/\n*.log\n"),
            ("src/a.go", "package a\n"),
            ("src/debug.log", "x\n"),
            ("build/out/app.bin", "x\n"),
            ("build/notes.txt", "x\n"),
            (".git/config", "x\n"),
        ]);
        let listed = |dir: &str, show_ignored: bool| -> Vec<(String, bool)> {
            ws.children(dir, show_ignored)
                .unwrap()
                .into_iter()
                .map(|entry| (entry.name, entry.ignored))
                .collect()
        };
        let entry = |name: &str, ignored: bool| (name.to_string(), ignored);

        assert_eq!(
            listed("", false),
            vec![entry("src", false), entry(".gitignore", false)]
        );
        assert_eq!(
            listed("", true),
            vec![
                entry("build", true),
                entry("src", false),
                entry(".gitignore", false),
            ]
        );
        assert_eq!(
            listed("src", true),
            vec![entry("a.go", false), entry("debug.log", true)]
        );
        // No rule names these two, but they are inside an ignored folder.
        assert_eq!(
            listed("build", true),
            vec![entry("out", true), entry("notes.txt", true)]
        );
        assert_eq!(listed("build/out", true), vec![entry("app.bin", true)]);
    }

    #[test]
    fn an_image_is_read_as_a_data_url_and_other_files_are_refused() {
        let (dir, ws) =
            workspace_with(&[("a.go", "package a\n"), ("icons/dot.png", "")]);
        fs::write(dir.path().join("icons/dot.png"), [0x89, b'P', b'N', b'G'])
            .unwrap();
        let image = ws.read_image("icons/dot.png").unwrap();
        assert_eq!(image.data_url, "data:image/png;base64,iVBORw==");
        assert_eq!(image.bytes, 4);
        assert_eq!(ws.read_image("a.go").unwrap_err().code, "not_an_image");
        assert_eq!(image_type("logo.SVG"), Some("image/svg+xml"));
        assert_eq!(image_type("Makefile"), None);
    }

    fn wait_for_index(ws: &Workspace) {
        ws.start_indexing();
        let began = Instant::now();
        while !ws.index_complete() {
            assert!(
                began.elapsed() < Duration::from_secs(10),
                "indexing did not finish"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// Waits until `done` gives true, for at most ten seconds.
    fn wait_until(what: &str, done: impl Fn() -> bool) {
        let began = Instant::now();
        while !done() {
            assert!(began.elapsed() < Duration::from_secs(10), "{what}");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn a_kept_hash_is_worked_out_again_only_when_the_file_changed() {
        let (dir, ws) = workspace_with(&[("a.txt", "one\n")]);
        let first = ws.hash_file_kept("a.txt").unwrap();
        assert_eq!(Some(&first), ws.hash_file("a.txt").as_ref());
        assert_eq!(ws.files_hashed(), 1);
        assert_eq!(ws.hash_file_kept("a.txt").unwrap(), first);
        assert_eq!(ws.files_hashed(), 1, "the file is not read again");

        // The file gets a longer content, so its size differs even when
        // the clock has not moved on.
        fs::write(dir.path().join("a.txt"), "one\ntwo\n").unwrap();
        let second = ws.hash_file_kept("a.txt").unwrap();
        assert_ne!(second, first);
        assert_eq!(Some(&second), ws.hash_file("a.txt").as_ref());
        assert_eq!(ws.files_hashed(), 2);

        fs::remove_file(dir.path().join("a.txt")).unwrap();
        assert_eq!(ws.hash_file_kept("a.txt"), None);
        fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        assert_eq!(ws.hash_file_kept("a.txt").unwrap(), first);
        assert_eq!(ws.hash_file_kept("missing.txt"), None);
        assert_eq!(ws.hash_file_kept("../outside.txt"), None);
    }

    #[test]
    fn a_change_of_content_updates_the_index_without_a_new_listing() {
        let (dir, ws) = workspace_with(&[
            ("src/meter.py", "def read():\n    return 1\n"),
            ("notes.txt", "x\n"),
        ]);
        wait_for_index(&ws);
        wait_until("the navigation index is ready", || ws.nav().is_ready());
        let named = |name: &str| ws.nav().definitions_named(name, "python");
        assert_eq!(named("read").len(), 1);

        // A file is added and one changes. The report says that only
        // content changed, so the files are not listed again: the added
        // file stays out of the list, and the changed one is read again.
        fs::write(dir.path().join("src/added.py"), "def more():\n").unwrap();
        fs::write(
            dir.path().join("src/meter.py"),
            "def read():\n    return 1\n\n\ndef reset():\n    pass\n",
        )
        .unwrap();
        let mut changes = Changes {
            dirs: vec!["src".into()],
            paths: vec!["src/added.py".into(), "src/meter.py".into()],
            entries_changed: false,
        };
        ws.files_changed(&changes);
        wait_until("the changed file is read again", || {
            named("reset").len() == 1
        });
        assert!(named("more").is_empty());
        assert_eq!(ws.indexed_files(), vec!["notes.txt", "src/meter.py"]);

        // The same report with a change of the names lists the files again.
        changes.entries_changed = true;
        ws.files_changed(&changes);
        wait_until("the added file is listed", || {
            ws.indexed_files().len() == 3 && named("more").len() == 1
        });
    }

    #[test]
    fn a_file_added_while_the_files_are_listed_is_in_the_list() {
        let (dir, ws) = workspace_with(&[("a.txt", "x\n")]);
        for number in 0..200 {
            fs::write(dir.path().join(format!("f{number:03}.txt")), "x\n")
                .unwrap();
            ws.start_indexing();
        }
        wait_until("the last file is listed", || {
            ws.indexed_files().contains(&"f199.txt".to_string())
        });
        assert_eq!(ws.indexed_files().len(), 201);
    }

    #[test]
    fn lists_folders_first_and_honours_ignore_rules() {
        let (_dir, ws) = workspace_with(&[
            (".gitignore", "build/\n*.log\n"),
            ("src/main.go", "package main\n"),
            ("build/out.bin", "x"),
            ("debug.log", "x"),
            ("README.md", "# hi\n"),
            (".codjiva/config.json", "{}"),
            (".git/HEAD", "ref"),
            ("Zeta.txt", "z"),
        ]);
        let names: Vec<String> = ws
            .children("", false)
            .unwrap()
            .into_iter()
            .map(|e| e.name)
            .collect();
        assert_eq!(names, vec!["src", ".gitignore", "README.md", "Zeta.txt"]);
        let inner = ws.children("src", false).unwrap();
        assert_eq!(inner[0].rel_path, "src/main.go");
        assert_eq!(inner[0].lang.as_deref(), Some("Go"));
    }

    #[test]
    fn refuses_paths_that_leave_the_workspace() {
        let (_dir, ws) = workspace_with(&[("a.txt", "a")]);
        for bad in ["../x", "/etc/passwd", "a/../../x"] {
            assert_eq!(
                ws.resolve(bad).unwrap_err().code,
                "outside_workspace",
                "{bad}"
            );
        }
        assert!(ws.resolve("a.txt").is_ok());
        assert!(ws.resolve("new/file/that/does/not/exist.txt").is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_symbolic_link_that_points_outside() {
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("secret.txt"), "s").unwrap();
        let (dir, ws) = workspace_with(&[("a.txt", "a")]);
        std::os::unix::fs::symlink(outside.path(), dir.path().join("link"))
            .unwrap();
        assert_eq!(
            ws.resolve("link/secret.txt").unwrap_err().code,
            "outside_workspace"
        );
    }

    #[test]
    fn describes_a_text_file_and_a_binary_file() {
        let (_dir, ws) =
            workspace_with(&[("a.py", "x = 1\ny = 2"), ("b.bin", "a\0b")]);
        let info = ws.file_info("a.py").unwrap();
        assert_eq!((info.lines, info.bytes, info.binary), (Some(2), 11, false));
        assert_eq!(info.lang.as_deref(), Some("Python"));
        assert!(info.hash.unwrap().starts_with("sha256:"));
        let binary = ws.file_info("b.bin").unwrap();
        assert_eq!((binary.lines, binary.binary), (None, true));
        assert_eq!(ws.read_text("b.bin").unwrap_err().code, "binary_file");
    }

    #[test]
    fn a_chunk_is_painted_with_the_style_its_first_lines_go_on_with() {
        let dir = tempfile::tempdir().unwrap();
        let mut text = String::from("2026-12-05 10:00:00 ERROR failed\n");
        // The lines of this one entry fill more than two chunks.
        while text.len() < 5 * 1024 * 1024 {
            text.push_str("\tat run (worker.go:12)\n");
        }
        text.push_str("2026-12-05 10:00:01 INFO fine\n\tmore\n");
        fs::write(dir.path().join("app.log"), &text).unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        let syntax = Syntax::parse(
            "start = '^\\d{4}-'\n[[rule]]\nname = \"error\"\n\
             match = 'ERROR'\nstyle = \"error\"\n",
        )
        .unwrap();
        let info = ws.open_lines("app.log").unwrap();
        assert_eq!(info.chunks.len(), 3);
        let last = ws
            .paint_chunk("app.log", 2, &info.stamp, &syntax, None, None)
            .unwrap();
        let count = last.lines.len();
        assert!(last.lines[..count - 2].iter().all(|rule| *rule == 1));
        assert_eq!(last.lines[count - 2..], [0, 0]);
        assert_eq!(last.complete as usize, count);
        // The answer for the chunk in between was kept on the way.
        let read = ws.file_maps.bytes_read();
        let middle = ws
            .paint_chunk("app.log", 1, &info.stamp, &syntax, None, None)
            .unwrap();
        assert!(middle.lines.iter().all(|rule| *rule == 1));
        assert!(ws.file_maps.bytes_read() - read < 3 * 1024 * 1024);

        // Lines that are added are painted from where the chunk ended,
        // with the rule the line in front of them has.
        let mut file = fs::OpenOptions::new()
            .append(true)
            .open(dir.path().join("app.log"))
            .unwrap();
        std::io::Write::write_all(&mut file, b"\tand more\nERROR un").unwrap();
        drop(file);
        let grown = ws.open_lines("app.log").unwrap();
        assert_eq!(grown.stamp, info.stamp);
        let added = ws
            .paint_chunk(
                "app.log",
                2,
                &info.stamp,
                &syntax,
                Some(last.tail),
                Some(0),
            )
            .unwrap();
        assert_eq!(added.start, last.tail);
        assert_eq!(added.lines, [0, 0]);
        assert_eq!(added.complete, 1);
    }

    #[test]
    fn a_log_file_is_followed_without_being_read_again_when_rewritten() {
        let (dir, ws) = workspace_with(&[("a.log", "one\n"), ("b.txt", "x")]);
        assert!(!ws.is_log_file("a.log"));
        ws.set_log_files(vec!["a.log".into(), "gone.log".into()]);
        assert!(ws.is_log_file("a.log"));
        // A log file that is not there is not left out of what the watcher
        // of folders reports.
        assert!(!ws.is_log_file("gone.log"));
        assert!(!ws.is_log_file("b.txt"));

        let info = ws.open_lines("a.log").unwrap();
        assert_eq!(
            ws.follow_lines("a.log", &info.stamp).unwrap().state,
            "same"
        );
        let path = dir.path().join("a.log");
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        std::io::Write::write_all(&mut file, b"two\n").unwrap();
        drop(file);
        let grown = ws.follow_lines("a.log", &info.stamp).unwrap();
        let now = grown.info.unwrap();
        assert_eq!(grown.state, "grew");
        assert_eq!((now.lines, now.stamp.as_str()), (2, info.stamp.as_str()));

        // The file is written over with a text of the same size. Its time
        // of last change is set to a later one here, because two writes
        // that follow each other at once can get the same time from the
        // file system, and the file would then count as unchanged.
        fs::write(&path, b"another\n").unwrap();
        let later = fs::metadata(&path).unwrap().modified().unwrap()
            + std::time::Duration::from_secs(2);
        let file = fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.set_modified(later).unwrap();
        drop(file);
        let written = ws.follow_lines("a.log", &info.stamp).unwrap();
        assert_eq!(
            (written.state, written.info.is_none()),
            ("rewritten", true)
        );
        // Opening the file again maps it as it is now.
        let again = ws.open_lines("a.log").unwrap();
        assert_ne!(again.stamp, info.stamp);
        assert_eq!(again.lines, 1);
    }

    #[test]
    fn the_whole_text_of_a_file_is_read_whatever_its_size() {
        // Longer than `read_text` gives, with a last line break and a byte
        // that is not valid UTF-8.
        let line = "a line of a long file\n";
        let mut bytes = line.repeat(VIEW_LIMIT_BYTES / line.len() + 10);
        let (dir, ws) = workspace_with(&[("b.bin", "a\0b"), ("long.log", "")]);
        fs::write(dir.path().join("long.log"), &bytes).unwrap();
        assert!(ws.read_text("long.log").unwrap().truncated);
        assert_eq!(ws.read_whole_text("long.log").unwrap(), bytes);

        let mut odd = bytes.clone().into_bytes();
        odd.push(0xff);
        fs::write(dir.path().join("long.log"), &odd).unwrap();
        bytes.push('\u{fffd}');
        assert_eq!(ws.read_whole_text("long.log").unwrap(), bytes);
        assert_eq!(
            ws.read_whole_text("b.bin").unwrap_err().code,
            "binary_file"
        );
    }

    #[test]
    fn hash_changes_when_the_file_changes() {
        let (dir, ws) = workspace_with(&[("a.txt", "one")]);
        let before = ws.hash_file("a.txt").unwrap();
        assert_eq!(before, hash_bytes(b"one"));
        fs::write(dir.path().join("a.txt"), "two").unwrap();
        assert_ne!(ws.hash_file("a.txt").unwrap(), before);
        assert!(ws.hash_file("missing.txt").is_none());
    }

    #[test]
    fn quick_open_prefers_file_name_matches_and_skips_ignored_files() {
        let (_dir, ws) = workspace_with(&[
            (".gitignore", "node_modules/\n"),
            ("core/orders/OrderBatchWriter.cpp", ""),
            ("core/orders/OrderBatchWriter.h", ""),
            ("docs/order_batch_notes.md", ""),
            ("node_modules/obw/index.js", ""),
            ("jobs/sweep.go", ""),
        ]);
        wait_for_index(&ws);
        let hits: Vec<String> = ws
            .search_files("obw", 10)
            .into_iter()
            .map(|h| h.rel_path)
            .collect();
        assert!(
            hits[0].ends_with("OrderBatchWriter.h")
                || hits[0].ends_with("OrderBatchWriter.cpp"),
            "{hits:?}"
        );
        assert!(!hits.iter().any(|h| h.contains("node_modules")), "{hits:?}");
        assert!(ws.search_files("", 10).is_empty());
        // The capitals of a name beat the same letters spread over a name and
        // its extension.
        assert!(
            fuzzy_score("src/OrderBatchWriter.cpp", &['o', 'b', 'w'])
                > fuzzy_score("src/job.ws", &['o', 'b', 'w'])
        );
        assert!(ws.search_files("zzzz", 10).is_empty());
    }

    #[test]
    fn files_named_finds_files_by_their_exact_name_in_any_folder() {
        let (_dir, ws) = workspace_with(&[
            (".gitignore", "build/\n"),
            ("include/sinks/FileSink.h", ""),
            ("src/sinks/FileSink.cpp", ""),
            ("src/sinks/FileSinkTest.cpp", ""),
            ("legacy/filesink.H", ""),
            ("build/FileSink.h", ""),
        ]);
        wait_for_index(&ws);
        let names = ["FileSink.h".to_string(), "FileSink.hpp".to_string()];
        assert_eq!(
            ws.files_named(&names),
            ["include/sinks/FileSink.h", "legacy/filesink.H"]
        );
        assert!(ws.files_named(&["Missing.h".to_string()]).is_empty());
        assert!(ws.files_named(&[]).is_empty());
    }

    #[test]
    fn the_navigation_index_is_filled_after_the_files_are_listed() {
        let (_dir, ws) = workspace_with(&[
            (
                "meter/meter.go",
                "package meter\n\nfunc Read() int { return 1 }\n",
            ),
            ("main.go", "package main\n\nfunc main() { meter.Read() }\n"),
        ]);
        wait_for_index(&ws);
        let began = Instant::now();
        while !ws.nav().is_ready() {
            assert!(
                began.elapsed() < Duration::from_secs(10),
                "the navigation index was not filled"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        // `Read` in `meter.Read()` starts at column 20 of line 3.
        let found = codjiva_nav::lookup(ws.nav(), "main.go", 3, 20, false)
            .expect("there is a name at that place");
        assert_eq!(found.name, "Read");
        assert!(found.certain);
        assert_eq!(
            (
                found.definitions[0].path.as_str(),
                found.definitions[0].line
            ),
            ("meter/meter.go", 3)
        );
    }

    #[test]
    fn lists_one_level_of_a_very_large_folder_quickly() {
        let dir = tempfile::tempdir().unwrap();
        for d in 0..200 {
            let sub = dir.path().join(format!("pkg{d:03}"));
            fs::create_dir(&sub).unwrap();
            for f in 0..100 {
                fs::write(sub.join(format!("file{f:03}.rs")), "").unwrap();
            }
        }
        let ws = Workspace::open(dir.path()).unwrap();
        let began = Instant::now();
        let top = ws.children("", false).unwrap();
        let one = ws.children("pkg100", false).unwrap();
        assert_eq!((top.len(), one.len()), (200, 100));
        assert!(
            began.elapsed() < Duration::from_millis(500),
            "listing took {:?}",
            began.elapsed()
        );
    }
}
